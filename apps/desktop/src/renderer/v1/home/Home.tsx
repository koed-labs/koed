import {
  LIGHT,
  HEAVY,
  GRAVITY,
  WALL_BOUNCE,
  BOUNCE_SPEED,
  STOP_SPEED,
  SAMPLE_WINDOW_MS,
  DRAG_START,
  throwVelocity
} from "../coin/coin-physics.js";
import {
  Fragment,
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject
} from "react";
import {
  Badge,
  Button,
  Dialog,
  DialogTrigger,
  Spinner,
  Tooltip,
  TooltipPopup,
  TooltipTrigger
} from "@koed-labs/ui";
import { Power, X } from "lucide-react";
import type { DesktopProject } from "../../../project-memory-ui.js";
import type { DesktopStatusStore } from "../../services/desktop-commands.js";
import { AiClientLogo } from "../../views/personal/AiClientLogo.js";
import type { ConversationClient } from "../conversation/presentation.js";
import {
  integrationConsentArgs,
  integrationConsentCopy,
  integrationConsentDescription,
  type IntegrationMutationCommand
} from "../../views/preferences/integration-consent.js";
import {
  COIN_BAND,
  COIN_LANE_DEPTH,
  coinBand,
  fitRestingSpots,
  placeRear,
  restingSpot,
  nearestLanding,
  rollKey,
  type CoinSpot
} from "./home-floor-layout.js";
import { useHomeFloor, type HomePreview } from "./use-home-floor.js";
import { rollLabel, rollLook } from "../coin/RollDetails.js";
import {
  CoinFace,
  CoinTip,
  RestingCoin,
  type CoinLook
} from "../coin/ConversationCoin.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import { useRecallVisit, useReducedMotion } from "./use-recall-visit.js";
import { useLiveRecall, type HomeRecall } from "./use-live-recall.js";
import type { PixelkinCuriosity } from "../pixelkin/stage.js";
import { useKinSpins } from "../pixelkin/use-kin-spin.js";
import { AntigravityProfileDialog } from "../onboarding/AntigravityProfileDialog.js";
import { antigravityProfileReady } from "../client-health.js";
import {
  ConnectionDetailsPopup,
  DiagnosticDisclosure,
  SettingsErrorNotice
} from "../settings-controls.js";
import type { ClientId } from "../onboarding/model.js";
import {
  chiefOfStaffBrand,
  projectKinLook,
  type AgentLook
} from "../pixelkin/agent-kin.js";
import {
  HOME_STAGE_LIMIT,
  formatHomeAgo,
  holdHomeOrder,
  historySummariesPending,
  homeHeat,
  rankHomeProjects,
  keycapPill,
  MODEL_UNAVAILABLE,
  type HomeClient,
  type HomeIngestion,
  type HomeProblem,
  type HomeProjectEntry,
  type HomeView
} from "./home-model.js";
import {
  layoutStage,
  type StageBox,
  type StageLayout,
  type StageSlot
} from "./stage-layout.js";
import { ProjectCoins } from "./ProjectCoins.js";
import { projectLayout } from "./project-coin-layout.js";
import "./home.css";
import "./home-onboarding.css";
import type { HomeOnboardingPhase } from "./use-home-startup.js";

// Re-ranking waits at least this long between moves so Kin don't jostle.
export const HOME_RERANK_MS = 6_000;
// Repeated activity for one Kin within this window shares one tile.
const FEED_COALESCE_MS = 1_200;

const useWindowFocused = () => {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const focus = () => setFocused(true);
    const blur = () => setFocused(false);
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
    };
  }, []);
  return focused;
};

const useNow = (intervalMs: number) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
};

// Closes a card opened from a button when the pointer goes down outside it or
// Escape is pressed.
const useDismiss = (
  root: RefObject<HTMLElement | null>,
  open: boolean,
  onDismiss: () => void
) => {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (
        event instanceof KeyboardEvent
          ? event.key === "Escape"
          : !root.current?.contains(event.target as Node)
      )
        dismiss.current();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open, root]);
};

// Long enough that sweeping the pointer across the keycaps doesn't flash
// reasons, short enough that a deliberate hover still finds them.
const HINT_DELAY_MS = 600;

// A keycap pill only ever names its action or a short state; the reason
// behind it waits for a deliberate hover or keyboard focus.
function Hinted({
  reasons,
  disabled,
  trigger,
  children
}: {
  reasons: readonly string[];
  disabled?: boolean;
  trigger: ReactElement<{ children?: ReactNode }>;
  children: ReactNode;
}) {
  const descriptionId = useId();
  if (!reasons.length) return cloneElement(trigger, undefined, children);
  return (
    <Tooltip disabled={disabled}>
      <TooltipTrigger
        delay={HINT_DELAY_MS}
        render={trigger}
        aria-describedby={descriptionId}
      >
        {children}
      </TooltipTrigger>
      {/* The popup mounts only while open; this keeps the reason announced. */}
      <span id={descriptionId} hidden>
        {reasons.join(" ")}
      </span>
      <TooltipPopup className="max-w-72">
        <span className="grid gap-1">
          {reasons.map((reason) => (
            <span key={reason}>{reason}</span>
          ))}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

// A detected client can be connected and a client needing attention repaired.
const clientCommand = (client: HomeClient): IntegrationMutationCommand | null =>
  client.id === "grok-build"
    ? null
    : client.state === "detected"
      ? `setup_${client.id}`
      : client.repairable
        ? `repair_${client.id}`
        : null;

function ClientAction({
  client,
  statusStore,
  onProfile,
  variant,
  label,
  onOpen,
  reasons = []
}: {
  client: HomeClient;
  statusStore: DesktopStatusStore;
  onProfile: () => void;
  onOpen?: OpenAiClient;
  // A pill under a keycap or a caption button.
  variant: "pill" | "primary" | "secondary";
  label?: string;
  // Why the action is offered, shown on hover or focus.
  reasons?: readonly string[];
}) {
  const command = clientCommand(client);
  const [open, setOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismiss(root, (open && !detailsOpen) || error !== null, () => {
    setOpen(false);
    setError(null);
  });
  if (client.id === "grok-build" && onOpen)
    return (
      <button
        type="button"
        className={`v1-home-${variant}`}
        aria-label="Manage Grok Build"
        onClick={(event) => onOpen(client.id, event.currentTarget)}
      >
        {label ?? (client.repairable ? "Repair" : "Connect")}
      </button>
    );
  if (!command) return null;
  const connect = client.state === "detected";
  const direct = command === "setup_antigravity";
  const copy = integrationConsentCopy[command];
  const run = async () => {
    setOpen(false);
    setBusy(true);
    setError(null);
    try {
      if (direct) {
        const { result, status } = await statusStore.runWithStatus<{
          ok: boolean;
          error?: string;
          message?: string;
          clientVersion?: string;
        }>("setup_antigravity", { operatorConsented: true });
        if (!result.ok)
          throw new Error(
            result.error ??
              result.message ??
              "Koed could not connect Antigravity."
          );
        // Only the CLI can run a Memory Model. The standalone App can capture on its own.
        const cli = status?.antigravity?.configured ?? !!result.clientVersion;
        if (cli && !antigravityProfileReady(status)) onProfile();
        return;
      }
      const result = await statusStore.run<{ ok?: boolean; message?: string }>(
        command,
        integrationConsentArgs(command, client.conflictingMcpName)
      );
      if (result?.ok === false)
        setError(result.message ?? "Nothing was changed.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      if (!direct) void statusStore.refresh();
    }
  };
  return (
    <div className="v1-home-client-action" ref={root}>
      <Hinted
        reasons={reasons}
        disabled={open || error !== null}
        trigger={
          <button
            type="button"
            className={`v1-home-${variant}`}
            ref={trigger}
            data-repair={!connect || undefined}
            disabled={busy}
            aria-expanded={direct ? undefined : open}
            aria-label={
              label
                ? undefined
                : `${connect ? "Connect" : "Repair"} ${client.name}`
            }
            onClick={() => {
              if (direct) return void run();
              setError(null);
              setOpen((value) => !value);
            }}
          />
        }
      >
        {busy
          ? connect
            ? "Connecting…"
            : "Repairing…"
          : (label ?? (connect ? "Connect" : "Repair"))}
      </Hinted>
      {open && (
        <span className="v1-home-consent" role="dialog" aria-label={copy.title}>
          <span className={connect ? undefined : "pr-6"}>
            <strong>{copy.title}</strong>
            {!connect && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="absolute top-1 right-1 size-7 border-0"
                aria-label="Cancel repair"
                onClick={() => {
                  setOpen(false);
                  trigger.current?.focus();
                }}
              >
                <X />
              </Button>
            )}
          </span>
          <span>
            {integrationConsentDescription(command, client.conflictingMcpName)}
          </span>
          <span className="v1-home-consent-actions">
            <button
              type="button"
              className="v1-home-primary"
              autoFocus
              onClick={() => void run()}
            >
              {connect
                ? copy.confirmLabel
                : client.conflictingMcpName
                  ? "Replace and repair"
                  : "Repair"}
            </button>
            {connect ? (
              <button type="button" onClick={() => setOpen(false)}>
                Cancel
              </button>
            ) : (
              client.detail && (
                <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
                  <DialogTrigger>View Details</DialogTrigger>
                  <ConnectionDetailsPopup
                    label={client.name}
                    diagnostic={client.detail}
                    action={client.detailAction}
                  />
                </Dialog>
              )
            )}
          </span>
        </span>
      )}
      {error !== null && (
        <div className="v1-home-consent">
          <strong role="alert">
            Couldn’t {connect ? "connect" : "repair"} {client.name}
          </strong>
          <DiagnosticDisclosure key={error} detail={error} />
          <span className="v1-home-consent-actions">
            <button
              type="button"
              className="v1-home-primary"
              onClick={() => {
                if (direct) return void run();
                setError(null);
                setOpen(true);
              }}
            >
              Try again
            </button>
            <button type="button" onClick={() => setError(null)}>
              Close
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

type OpenAiClient = (id: ClientId, opener: HTMLButtonElement) => void;

function KeycapPill({
  client,
  onOpen,
  statusStore,
  onProfile
}: {
  client: HomeClient;
  statusStore: DesktopStatusStore;
  onProfile: () => void;
  onOpen?: OpenAiClient;
}) {
  const { action, text, reasons } = keycapPill(client);
  if (action)
    return (
      <ClientAction
        client={client}
        statusStore={statusStore}
        onProfile={onProfile}
        onOpen={onOpen}
        variant="pill"
        reasons={reasons}
      />
    );
  if (!text) return null;
  return (
    <Hinted
      reasons={reasons}
      trigger={
        <span
          className="v1-home-pill"
          tabIndex={reasons.length ? 0 : undefined}
        />
      }
    >
      {text}
    </Hinted>
  );
}

function Keycaps({
  clients,
  statusStore,
  onProfile,
  floor,
  onOpen
}: {
  floor: Pick<FloorCoinsInput, "selection" | "select">;
  clients: readonly HomeClient[];
  statusStore: DesktopStatusStore;
  onProfile: () => void;
  onOpen?: OpenAiClient;
}) {
  if (!clients.length) return null;
  return (
    <ul className="v1-home-keycaps" aria-label="AI Clients">
      {clients.map((client) => (
        <li
          key={client.id}
          data-state={client.state}
          data-model-problem={client.modelProblem || undefined}
        >
          <button
            type="button"
            className="v1-home-keycap"
            data-client={client.id}
            aria-label={`Select ${client.name}`}
            aria-pressed={
              floor.selection?.kind === "client" &&
              floor.selection.key === client.id
            }
            title={`${client.name} · ${client.label}${client.modelProblem ? ` · ${MODEL_UNAVAILABLE}` : ""}`}
            onClick={(event) => {
              if (event.detail === 2 && onOpen)
                onOpen(client.id, event.currentTarget);
              else floor.select("client", client.id);
            }}
          >
            <AiClientLogo id={client.id} />
          </button>
          <KeycapPill
            onOpen={onOpen}
            client={client}
            statusStore={statusStore}
            onProfile={onProfile}
          />
          {client.detail && !client.repairable && (
            <Dialog>
              <DialogTrigger
                render={<Button size="sm" variant="ghost" />}
                aria-label={`View details for ${client.name}`}
              >
                View details
              </DialogTrigger>
              <ConnectionDetailsPopup
                label={client.name}
                diagnostic={client.detail}
                action={client.detailAction}
              />
            </Dialog>
          )}
        </li>
      ))}
    </ul>
  );
}

function ProblemAction({
  problem,
  statusStore,
  primary
}: {
  problem: HomeProblem;
  statusStore: DesktopStatusStore;
  primary: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = problem.action;
  if (!action) return null;
  const run = async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    try {
      await statusStore.run(
        action.command,
        action.requiresConsent
          ? integrationConsentArgs(action.command, problem.conflictingMcpName)
          : undefined
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="v1-home-action">
      {confirming ? (
        <>
          <span>
            {action.command === "repair_claude" && problem.conflictingMcpName
              ? integrationConsentDescription(
                  action.command,
                  problem.conflictingMcpName
                )
              : "This changes software on this Mac. Continue?"}
          </span>
          <Button type="button" variant="outline" onClick={() => void run()}>
            {action.command === "repair_claude" && problem.conflictingMcpName
              ? "Replace and repair"
              : "Continue"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          type="button"
          variant="outline"
          size={primary ? "lg" : "default"}
          disabled={busy}
          onClick={() =>
            action.requiresConsent ? setConfirming(true) : void run()
          }
        >
          {busy ? <Spinner /> : action.command === "start" ? <Power /> : null}
          {busy ? "Working…" : action.label}
        </Button>
      )}
      {error && (
        <SettingsErrorNotice
          message="Could not complete the action."
          detail={error}
        />
      )}
    </div>
  );
}

function ProblemList({
  problems,
  primary,
  statusStore,
  compact = false
}: {
  problems: readonly HomeProblem[];
  primary: HomeProblem | null;
  statusStore: DesktopStatusStore;
  compact?: boolean;
}) {
  return (
    <ul
      className={`v1-home-problems ${compact ? "v1-home-problems-compact" : ""}`}
    >
      {problems.map((problem) => (
        <li key={problem.id}>
          <span className="v1-home-dot" aria-hidden="true" />
          <div>
            <strong>{problem.title}</strong>
            <span>{problem.message}</span>
            {problem.detail && (
              <DiagnosticDisclosure
                key={problem.detail}
                detail={problem.detail}
              />
            )}
          </div>
          <ProblemAction
            problem={problem}
            statusStore={statusStore}
            primary={problem.id === primary?.id}
          />
        </li>
      ))}
    </ul>
  );
}

type Feed = { key: number; added: number; at: number };

// Room kept under the Kin for the caption until it has been measured.
const CAPTION_FALLBACK = 120;
// The caption sits this far above the stage's bottom edge, with a gap above.
const CAPTION_INSET = 28 + 16;

type MeasuredStage = StageBox & {
  // Room kept at the bottom for the caption.
  reserve: number;
  // Room taken at the top by the AI Client keycaps; 0 when there are none.
  top: number;
};

// Measures the stage, its caption and its keycap row so the layout can fit
// the Kin between them. The height it reports excludes the keycap row.
function useStageBox(
  stage: RefObject<HTMLElement | null>,
  caption: RefObject<HTMLElement | null>,
  topRow: RefObject<HTMLElement | null>
) {
  const [box, setBox] = useState<MeasuredStage | null>(null);
  // Kin glide when the order changes, but a new measurement (the first one,
  // or a window resize) moves them at once instead of bouncing them there.
  const [settled, setSettled] = useState(true);
  const last = useRef<MeasuredStage | null>(null);
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      const reserve =
        (caption.current?.getBoundingClientRect().height ?? 0) + CAPTION_INSET;
      const row = topRow.current?.getBoundingClientRect();
      const top = row && row.height > 0 ? row.bottom - rect.top : 0;
      const { width } = rect;
      const height = rect.height - top;
      if (!width || !rect.height) return;
      const current = last.current;
      if (
        current?.width === width &&
        current.height === height &&
        current.reserve === reserve &&
        current.top === top
      )
        return;
      last.current = { width, height, reserve, top };
      setSettled(false);
      setBox(last.current);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    // The floor can arrive after the Project preview. Its inspector adds
    // caption padding without changing the caption's content size.
    if (caption.current)
      observer.observe(caption.current, { box: "border-box" });
    if (topRow.current) observer.observe(topRow.current);
    return () => observer.disconnect();
  }, [stage, caption, topRow]);
  useEffect(() => {
    if (settled) return;
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, [settled, box]);
  return [box, settled] as const;
}

const placementStyle = (layout: StageLayout, index: number) => {
  const placement = layout.placements[index]!;
  return {
    "--kin-x": `calc(50% + ${placement.x}px)`,
    "--kin-y": `${placement.bottom}px`,
    "--kin-size": `${placement.size}px`
  } as CSSProperties;
};

// The beam starts under the keycap row rather than behind it.
const spotStyle = ({ spot }: StageLayout, top = 0, colour?: string) =>
  ({
    "--spot-light": colour,
    "--spot-top": `${top}px`,
    "--spot-x": `${spot.x}px`,
    "--spot-y": `${spot.bottom}px`,
    "--spot-size": `${spot.size}px`
  }) as CSSProperties;

function ProjectsStage({
  entries,
  recall,
  caption,
  keycaps,
  floorCoins,
  now,
  onOpenProject,
  onOpenRecall,
  onDropConversation,
  leadHopKey = 0
}: {
  entries: readonly HomeProjectEntry[];
  caption: ReactNode;
  // The AI Client keycap row along the top of the stage.
  keycaps?: ReactNode;
  // Conversations in no Project, lying on the floor.
  floorCoins: FloorCoinsInput;
  now: number;
  onOpenProject: (projectId: string) => void;
  onOpenRecall?: (taskId: string) => void;
  // Adds a floor coin's conversation to a Project; true once it is added.
  onDropConversation?: (key: string, projectId: string) => Promise<boolean>;
  // Bumped when a coin lands on the lead Kin.
  leadHopKey?: number;
  recall?: HomeRecall;
}) {
  const reactions = useLiveRecall(recall);
  const reduced = useReducedMotion();
  const global = reactions.get(null);
  const visit = useRecallVisit(global, !reduced);
  const focused = useWindowFocused();
  const kinSpin = useKinSpins();
  // The Kin a dragged coin is over, and whether it has stayed long enough
  // for letting go to add the conversation.
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  // A Kin hops each time it takes a conversation in.
  const [received, setReceived] = useState<ReadonlyMap<string, number>>(
    new Map()
  );
  const coinDrop = useMemo<CoinDrop | undefined>(
    () =>
      onDropConversation
        ? {
            onTarget: setDropTarget,
            onDrop: async (key, projectId) => {
              const added = await onDropConversation(key, projectId);
              if (added)
                setReceived((current) =>
                  new Map(current).set(
                    projectId,
                    (current.get(projectId) ?? 0) + 1
                  )
                );
              return added;
            }
          }
        : undefined,
    [onDropConversation]
  );
  const [pointerOver, setPointerOver] = useState(false);
  const held = (focused && pointerOver) || !!visit;
  const ranked = useMemo(() => rankHomeProjects(entries), [entries]);
  const [shown, setShown] = useState<string[]>(ranked);
  const appliedAt = useRef(0);
  useEffect(() => {
    if (held) {
      setShown((current) => holdHomeOrder(current, ranked));
      return;
    }
    const apply = () => {
      appliedAt.current = Date.now();
      setShown(ranked);
    };
    const wait = appliedAt.current + HOME_RERANK_MS - Date.now();
    if (wait <= 0) {
      apply();
      return;
    }
    // Show new or removed Projects now; the move waits for the throttle.
    setShown((current) => holdHomeOrder(current, ranked));
    const timer = window.setTimeout(apply, wait);
    return () => window.clearTimeout(timer);
  }, [ranked, held]);

  // Counts come from the Project summaries; a rise feeds that Kin once.
  const counts = useRef<Map<string, number> | null>(null);
  const [feeds, setFeeds] = useState<ReadonlyMap<string, Feed>>(new Map());
  const feedKey = useRef(0);
  useEffect(() => {
    const previous = counts.current;
    counts.current = new Map(
      entries.map(({ id, eventCount }) => [id, eventCount])
    );
    // The first load is history, not new activity: nothing to replay.
    if (!previous || reduced) return;
    const at = Date.now();
    setFeeds((current) => {
      const next = new Map(current);
      for (const { id, eventCount } of entries) {
        const added = eventCount - (previous.get(id) ?? eventCount);
        if (added <= 0) continue;
        const last = next.get(id);
        next.set(
          id,
          last && at - last.at < FEED_COALESCE_MS
            ? { ...last, added: last.added + added }
            : { key: ++feedKey.current, added, at }
        );
      }
      return next;
    });
  }, [entries, reduced]);

  const stageRef = useRef<HTMLElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const topRowRef = useRef<HTMLDivElement>(null);
  const [box, settled] = useStageBox(stageRef, captionRef, topRowRef);
  // The ordering effect runs after render. Drop removed IDs immediately so
  // a vacated spot is available even on the frame a Project disappears.
  const onStage = useMemo(() => {
    const available = new Set(ranked);
    return shown.filter((id) => available.has(id)).slice(0, HOME_STAGE_LIMIT);
  }, [shown, ranked]);
  // Pin the borrowed spot for the whole visit, even if other recalls start.
  // The random task UUID chooses among idle Kins before borrowing a busy spot.
  const full = !!visit && onStage.length === HOME_STAGE_LIMIT;
  const [borrowed, setBorrowed] = useState<{
    key: string | number;
    id: string;
  } | null>(null);
  let borrowedId = full ? borrowed?.id : undefined;
  if (!full && borrowed) setBorrowed(null);
  if (
    full &&
    global &&
    (borrowed?.key !== global.key || !onStage.includes(borrowed.id))
  ) {
    const idle = onStage.filter((id) => !reactions.has(id));
    const candidates = idle.length ? idle : onStage;
    const random = parseInt(String(global.key).slice(0, 8), 16);
    borrowedId = candidates[random % candidates.length]!;
    setBorrowed({ key: global.key, id: borrowedId });
  }
  const replaced = full
    ? entries.find((entry) => entry.id === borrowedId)
    : undefined;
  const guestRank = replaced ? onStage.indexOf(replaced.id) : onStage.length;
  const band = coinBand(floorCoins, box?.width);
  const base = (box?.reserve ?? CAPTION_FALLBACK) + band;
  const width = box?.width ?? 880;
  const count = Math.max(1, onStage.length + Number(!!visit && !full));
  const minimum = count > 3 ? Math.min(399, 295 + width * 0.12) : 294;
  const room = Math.max(minimum, (box?.height ?? 620) - base);
  const size = { width, height: room + base + (box?.top ?? 0) };
  const layout = projectLayout(width, room, base, count, onStage.length === 2);
  const guestSpin = kinSpin("global-recall");
  const GuestControl = onOpenRecall ? "button" : "div";
  // Kin render in a fixed order so a re-rank moves them instead of remounting.
  const stageKin = entries
    .filter(({ id }) => onStage.includes(id))
    .map((entry) => ({
      entry,
      rank: onStage.indexOf(entry.id),
      look: projectKinLook(entry.id, entry.kin, entry.kinItems)
    }));
  const lead = stageKin.find(({ rank }) => rank === 0);
  const spotlight =
    visit && guestRank === 0 ? chiefOfStaffBrand.look : lead?.look;
  return (
    <section
      ref={stageRef}
      style={{ minHeight: minimum + base + (box?.top ?? 0) }}
      className="v1-home-stage v1-home-stage-projects"
      data-settling={!settled || undefined}
      aria-label="Most active Projects"
      data-reduced-motion={reduced || undefined}
      onPointerEnter={() => setPointerOver(true)}
      onPointerLeave={() => setPointerOver(false)}
    >
      <div
        className="v1-kin-spot"
        aria-hidden="true"
        style={spotStyle(layout, box?.top, spotlight?.palette.base)}
      />
      <div className="v1-home-stage-top" ref={topRowRef}>
        {keycaps}
      </div>
      {visit && global && (
        <GuestControl
          className="v1-home-kin v1-home-chief"
          {...(onOpenRecall
            ? {
                type: "button" as const,
                onClick: () => onOpenRecall(global.key)
              }
            : { role: "img" })}
          aria-label={
            onOpenRecall
              ? "Open global recall for Chief of Staff"
              : "Chief of Staff · Global recall"
          }
          data-front={guestRank < 3 || undefined}
          style={placementStyle(layout, guestRank)}
          {...guestSpin.handlers}
        >
          <Pixelkin
            presentation="stage"
            {...chiefOfStaffBrand}
            size={layout.placements[guestRank]!.size}
            expression="happy"
            spin={guestSpin.spin}
            reaction={visit.reaction}
            transition={
              visit.transition && {
                ...visit.transition,
                other: replaced
                  ? {
                      look: projectKinLook(
                        replaced.id,
                        replaced.kin,
                        replaced.kinItems
                      )
                    }
                  : null
              }
            }
          />
          <span className="v1-home-kin-shadow" aria-hidden="true" />
          <span className="v1-home-kin-label">
            <strong>Chief of Staff</strong>
            {guestRank < 3 && <span>Global recall</span>}
          </span>
        </GuestControl>
      )}
      {stageKin.map(({ entry, rank, look }) => {
        // Keep the Project in its position, with drop and navigation disabled
        // while the Chief occupies its spot.
        const hidden = replaced?.id === entry.id;
        const front = rank < 3;
        const feed = feeds.get(entry.id);
        const ago = formatHomeAgo(entry.latestAt, now);
        const spinProps = kinSpin(entry.id);
        const cue = reactions.get(entry.id) ?? null;
        return (
          <Fragment key={entry.id}>
            <button
              type="button"
              className="v1-home-kin"
              data-lead={rank === 0 || undefined}
              data-linked={
                floorCoins.assigned?.projectIds.includes(entry.id) || undefined
              }
              hidden={hidden}
              disabled={hidden}
              data-coin-target={(!hidden && rank === 0) || undefined}
              data-coin-project={hidden ? undefined : entry.id}
              data-front={front || undefined}
              data-drop-project={coinDrop && !hidden ? entry.id : undefined}
              data-drop={
                dropTarget?.id === entry.id
                  ? dropTarget.armed
                    ? "ready"
                    : "pending"
                  : undefined
              }
              data-heat={homeHeat(entry.latestAt, now)}
              style={{
                ...placementStyle(layout, rank),
                maxWidth: width / (front ? 3 : 4) - 8
              }}
              title={
                front
                  ? undefined
                  : `${entry.name} · ${entry.eventCount.toLocaleString()} events · ${ago}`
              }
              aria-label={
                cue && onOpenRecall
                  ? `Open recall for ${entry.name}`
                  : `Select Project ${entry.name}, ${entry.eventCount} captured events, active ${ago}`
              }
              aria-pressed={
                cue && onOpenRecall
                  ? undefined
                  : floorCoins.selection?.kind === "project" &&
                    floorCoins.selection.key === entry.id
              }
              {...spinProps.handlers}
              onClick={(event) => {
                if (cue && onOpenRecall) onOpenRecall(cue.key);
                else if (event.detail === 2) onOpenProject(entry.id);
                else floorCoins.select("project", entry.id);
              }}
            >
              {feed && (
                <span
                  key={feed.key}
                  className="v1-home-feed"
                  aria-hidden="true"
                >
                  <i />
                  <b>+{feed.added}</b>
                </span>
              )}
              <Pixelkin
                presentation="stage"
                look={look}
                reaction={cue}
                size={layout.placements[rank]!.size}
                expression={
                  homeHeat(entry.latestAt, now) === 3 ? "happy" : null
                }
                hopKey={
                  (feed?.key ?? 0) +
                  (rank === 0 ? leadHopKey : 0) +
                  (received.get(entry.id) ?? 0)
                }
                spin={spinProps.spin}
                curiosity={homeCuriosity}
              />
              <span className="v1-home-kin-shadow" aria-hidden="true" />
              {dropTarget?.id === entry.id && (
                <span className="v1-home-kin-drop" aria-hidden="true">
                  {dropTarget.armed ? `Add to ${entry.name}` : null}
                </span>
              )}
              <span className="v1-home-kin-label">
                <strong>{entry.name}</strong>
                {/* Back-row Kin carry just a name; the rest is in the tooltip. */}
                {front && (
                  <span>
                    {entry.eventCount.toLocaleString()} events · {ago}
                  </span>
                )}
              </span>
            </button>
            {!hidden && floorCoins.onOpen && (
              <ProjectCoins
                entry={entry}
                at={layout.placements[rank]!}
                front={front}
                size={size}
                floor={floorCoins}
                now={now}
                colour={look.palette.base}
              />
            )}
          </Fragment>
        );
      })}
      {floorCoins.onOpen && floorCoins.conversations.length > 0 && (
        <FloorCoins
          width={box?.width}
          floor={box?.reserve ?? CAPTION_FALLBACK}
          coins={floorCoins}
          drop={coinDrop}
        />
      )}
      <div className="v1-home-caption" ref={captionRef}>
        {caption}
      </div>
      {floorCoins.bar}
    </section>
  );
}

function historyIndexingLine(
  { indexed, pendingSummaries }: NonNullable<HomeIngestion["indexing"]>,
  total: number | null
) {
  const count = total === null ? `${indexed}` : `${indexed} of ${total}`;
  return `${count} indexed${pendingSummaries ? ` · ${pendingSummaries} awaiting summaries` : ""}`;
}

// Every Home state shares one stage; without Projects the Koed Kin stands
// alone in the spotlight above the caption.
const soloSlots: readonly StageSlot[] = [{ x: 0, y: 0, size: 96, label: 0 }];

function SoloStage({
  recall,
  onOpenRecall,
  agent,
  expression,
  label,
  caption,
  keycaps,
  floorCoins,
  wide = false,
  hopKey,
  showStageHost = true
}: {
  recall?: HomeRecall;
  onOpenRecall?: (taskId: string) => void;
  agent: HomeAgent;
  expression: "neutral" | "surprised" | "happy";
  label: string;
  caption: ReactNode;
  // The AI Client keycap row along the top of the stage.
  keycaps?: ReactNode;
  // Conversations in no Project, lying on the floor.
  floorCoins: FloorCoinsInput;
  wide?: boolean;
  // Bumped when a coin lands on the Koed Kin.
  hopKey?: number;
  showStageHost?: boolean;
}) {
  const stageRef = useRef<HTMLElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const topRowRef = useRef<HTMLDivElement>(null);
  const [box, settled] = useStageBox(stageRef, captionRef, topRowRef);
  const band = coinBand(floorCoins, box?.width);
  const layout = layoutStage(
    box,
    (box?.reserve ?? CAPTION_FALLBACK) + band,
    soloSlots,
    band > 0
  );
  const hostSpin = useKinSpins()("host");
  const global = useLiveRecall(recall).get(null);
  const visit = useRecallVisit(global, !useReducedMotion());
  const openRecall =
    visit && global && onOpenRecall
      ? () => onOpenRecall(global.key)
      : undefined;
  const HostControl = openRecall ? "button" : "div";
  return (
    <section
      ref={stageRef}
      style={
        band > COIN_BAND
          ? {
              minHeight:
                340 + band + (box?.reserve ?? CAPTION_INSET) - CAPTION_INSET
            }
          : undefined
      }
      className="v1-home-stage"
      data-settling={!settled || undefined}
      aria-label={label}
    >
      <div
        className="v1-kin-spot"
        aria-hidden="true"
        style={spotStyle(layout, box?.top)}
      />
      <div className="v1-home-stage-top" ref={topRowRef}>
        {keycaps}
      </div>
      <HostControl
        className="v1-home-host"
        {...(openRecall && {
          type: "button" as const,
          "aria-label": "Open global recall for Chief of Staff",
          onClick: openRecall
        })}
        data-coin-target
        style={placementStyle(layout, 0)}
        {...(showStageHost || visit ? hostSpin.handlers : {})}
      >
        {visit ? (
          <Pixelkin
            presentation="stage"
            {...chiefOfStaffBrand}
            size={layout.placements[0]!.size}
            spin={hostSpin.spin}
            expression="happy"
            reaction={visit.reaction}
            transition={
              visit.transition && {
                ...visit.transition,
                other: showStageHost ? agent : null
              }
            }
          />
        ) : (
          showStageHost && (
            <Pixelkin
              presentation="stage"
              look={agent.look}
              gradientTop={agent.gradientTop}
              size={layout.placements[0]!.size}
              expression={expression}
              hopKey={hopKey}
              spin={hostSpin.spin}
              curiosity={homeCuriosity}
            />
          )
        )}
        {(showStageHost || visit) && (
          <span className="v1-home-kin-shadow" aria-hidden="true" />
        )}
      </HostControl>
      {floorCoins.onOpen && floorCoins.conversations.length > 0 && (
        <FloorCoins
          width={box?.width}
          floor={box?.reserve ?? CAPTION_FALLBACK}
          coins={floorCoins}
        />
      )}
      <div
        className="v1-home-caption"
        data-wide={wide || undefined}
        ref={captionRef}
      >
        {caption}
      </div>
      {floorCoins.bar}
    </section>
  );
}

// New sidebar Conversations travel from their AI Client as golden coins.
const COIN_FLIGHT_MS = 1_600;
const MAX_CONCURRENT_COINS = 4;
// Inventory supplies activity timestamps, without an import flag on each row.
const ARRIVAL_WINDOW_MS = 120_000;

type Coin = {
  key: number;
  from: { x: number; y: number };
  to: { x: number; y: number };
  client: HomeConversation["client"];
  conversationKey: string;
};

export type HomeConversation = {
  sessionId?: string;
  key: string;
  aliases: readonly string[];
  title?: string;
  latestAt?: string;
  client: ConversationClient["id"];
  projectIds: readonly string[];
};

const centre = (element: Element) => {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};

// Home's Kin watch a coin in the air, the most recently thrown if several
// are, and now and then glance down at coins on the floor or up at AI
// Clients before looking back at the pointer.
const homeCuriosity: PixelkinCuriosity = {
  lure: (kin) => {
    let latest: { element: Element; flown: number } | null = null;
    for (const coin of kin
      .closest(".v1-home-stage")
      ?.querySelectorAll('.v1-coin-host[data-motion="flying"]') ?? []) {
      const flown = Number((coin as HTMLElement).dataset.flown ?? 0);
      if (!latest || flown > latest.flown) latest = { element: coin, flown };
    }
    return latest ? centre(latest.element) : null;
  },
  interests: (kin) =>
    [
      ...(kin
        .closest(".v1-home-stage")
        ?.querySelectorAll(
          '.v1-home-floor > .v1-coin-host[data-motion="rest"], .v1-home-keycap'
        ) ?? [])
    ].map(centre)
};

function FlyingCoin({ coin, onDone }: { coin: Coin; onDone: () => void }) {
  const ref = useRef<HTMLSpanElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof element.animate !== "function") {
      done.current();
      return;
    }
    const { from, to } = coin;
    const layer = element.parentElement;
    const landing = Array.from(
      layer?.parentElement?.querySelectorAll<HTMLElement>(
        ".v1-home-project-coin"
      ) ?? []
    ).find(
      (button) => button.dataset.coinConversation === coin.conversationKey
    );
    const origin = layer?.getBoundingClientRect();
    const end = landing && origin ? centre(landing) : null;
    const destination =
      end && origin ? { x: end.x - origin.left, y: end.y - origin.top } : null;
    if (landing) landing.dataset.arriving = "";
    // Approach the Kin from above, then tip flat at the actual resting spot.
    const peak = Math.min(from.y, to.y) - 70;
    const animation = element.animate(
      destination
        ? Array.from({ length: 49 }, (_, i) => {
            const t = i / 48;
            const u = Math.min(1, t / 0.8);
            const x =
              from.x +
              (to.x - from.x) * u +
              (destination.x - to.x) * Math.max(0, (t - 0.8) / 0.2);
            const y = from.y + (destination.y - from.y + 122) * t * t - 122 * t;
            return {
              transform: `translate(${x}px, ${y}px) rotateY(${u * 360}deg) scaleY(${1 - 0.4 * Math.max(0, (t - 0.8) / 0.2)})`,
              opacity: Math.min(1, t * 8)
            };
          })
        : [
            {
              transform: `translate(${from.x}px, ${from.y}px) scale(0.5)`,
              opacity: 0
            },
            {
              transform: `translate(${(from.x + to.x) / 2}px, ${peak}px) scale(1)`,
              opacity: 1,
              offset: 0.45
            },
            {
              transform: `translate(${to.x}px, ${to.y}px) scale(0.9)`,
              opacity: 1,
              offset: 0.9
            },
            {
              transform: `translate(${to.x}px, ${to.y + 6}px) scale(0.4)`,
              opacity: 0
            }
          ],
      {
        duration: COIN_FLIGHT_MS,
        easing: "cubic-bezier(0.4, 0, 0.6, 1)",
        fill: "both"
      }
    );
    animation.onfinish = () => {
      if (landing?.isConnected)
        landing.animate(
          [
            { translate: "0 -5px" },
            { translate: "0 0" },
            { translate: "0 -2px" },
            { translate: "0 0" }
          ],
          { duration: 270, easing: "ease-out" }
        );
      done.current();
    };
    return () => {
      if (landing) delete landing.dataset.arriving;
      animation.cancel();
    };
  }, [coin]);
  return (
    <span className="v1-home-coin" ref={ref}>
      {/* Falling face-on into the Kin, warm from the AI Client's keycap. */}
      <CoinFace
        look={{ client: coin.client, turns: 24, pose: "standing", glow: 0.6 }}
        vectorSize={18}
      />
    </span>
  );
}

export type HomeLooseConversation = {
  sessionId?: string;
  key: string;
  // Earlier keys this Conversation went by, so a draft that gets its
  // permanent key isn't mistaken for a new arrival.
  aliases?: readonly string[];
  title: string;
  latestAt: string;
  client: ConversationClient["id"];
};
// A dragged coin must stay over a Kin this long before letting go adds its
// conversation, so one flung across the stage doesn't add by accident.
export const COIN_DROP_ARM_MS = 500;
type DropTarget = { id: string; armed: boolean };
type CoinDrop = {
  onTarget: (target: DropTarget | null) => void;
  onDrop: (key: string, projectId: string) => Promise<boolean>;
};
type FloorCoinsInput = ReturnType<typeof useHomeFloor>["floor"] & {
  // Keys of Conversations that arrived after load and are still to be thrown
  // in; a coin reports its launch and is then left alone.
  thrown: ReadonlySet<string>;
  launched: (key: string) => void;
  // Where each coin lies, kept across remounts of the floor.
  resting: Map<string, CoinSpot>;
};
// Every hardware sample behind a pointer move, falling back to the event.
const coalesced = (event: PointerEvent) => {
  const events = event.getCoalescedEvents?.() ?? [];
  return events.length ? events : [event];
};

// Conversations in no Project are coins on the stage floor, just above the
// caption. Ones already there at load rest at scattered spots; a Conversation
// that appears later is thrown out of its AI Client's key in a random direction
// and bounces to rest wherever it lands. Click to preview it below the floor.
function FloorCoins({
  width,
  floor,
  coins,
  drop
}: {
  width: number | undefined;
  floor: number;
  coins: FloorCoinsInput;
  drop?: CoinDrop | undefined;
}) {
  const reduced = useReducedMotion();
  const { resting } = coins;
  const [, refreshSpots] = useState(0);
  const onSettle = (key: string, spot: CoinSpot) => {
    resting.set(key, spot);
    refreshSpots((version) => version + 1);
  };
  const { conversations, rolls, selection, select } = coins;

  const half = Math.max(0, (width ?? 900) / 2 - 40);
  // Coins already lying keep their spots; the rest are spread in a fixed
  // order, so a new arrival never shifts them. With reduced motion arrivals
  // aren't thrown, so they are placed the same way.
  const offsets = new Map(
    conversations.map(({ key, frontOffset }) => [key, frontOffset])
  );
  const front = new Map<string, CoinSpot>();
  for (const [key, spot] of resting)
    if (
      offsets.has(key) &&
      !coins.rear.has(key) &&
      !spot.back &&
      offsets.get(key) === spot.frontOffset
    )
      front.set(key, spot);
  const { spots, placed, corrected } = fitRestingSpots(
    front,
    width === undefined ? undefined : half
  );
  const rear = placeRear(coins, width, resting, placed);
  placed.push(...rear.values());
  const hiddenRoll = coins.released && rollKey(coins.released.id);
  useLayoutEffect(() => {
    for (const key of resting.keys())
      if (!offsets.has(key) && !rear.has(key) && key !== hiddenRoll)
        resting.delete(key);
    for (const [key, spot] of rear) resting.set(key, spot);
    for (const { key, prior, spot } of corrected) {
      // A flight may have settled since render; keep its newer position.
      if (resting.get(key) === prior) resting.set(key, spot);
    }
  });
  if (!conversations.length) return null;
  for (const { key, frontOffset } of [...conversations].sort((a, b) =>
    a.key.localeCompare(b.key)
  ))
    if (
      !rear.has(key) &&
      !spots.has(key) &&
      (reduced || !coins.thrown.has(key))
    ) {
      const spot = restingSpot(
        key,
        half,
        placed,
        frontOffset,
        resting.get(key)
      );
      spots.set(key, spot);
      placed.push(spot);
    }
  return (
    <div
      className="v1-home-floor"
      aria-label="Conversations in no Project"
      data-selecting={
        selection && selection.kind !== "project" ? selection.kind : undefined
      }
    >
      {rolls.map((roll) => (
        <FloorCoin
          key={rollKey(roll.id)}
          item={roll}
          home={rear.get(rollKey(roll.id))!}
          resting={resting}
          onSettle={onSettle}
          floor={floor}
          half={half}
          selected={selection?.kind === "roll" && selection.key === roll.id}
          onSelect={(direct) =>
            direct ? coins.unpack(roll) : select("roll", roll.id)
          }
        />
      ))}
      {conversations.map((conversation) => (
        <FloorCoin
          key={conversation.key}
          item={conversation}
          home={
            rear.get(conversation.key) ??
            spots.get(conversation.key) ??
            restingSpot(conversation.key, half, [], conversation.frontOffset)
          }
          resting={resting}
          onSettle={onSettle}
          thrown={coins.thrown.has(conversation.key)}
          launched={coins.launched}
          floor={floor}
          half={half}
          selected={
            selection?.kind === "coin" && selection.key === conversation.key
          }
          clientMatch={
            selection?.kind === "client" &&
            selection.key === conversation.client
          }
          onSelect={(direct) =>
            direct
              ? coins.onOpen?.(conversation.key)
              : select("coin", conversation.key)
          }
          origin={
            coins.released?.coins.includes(conversation)
              ? coins.expanded
              : undefined
          }
          drop={drop}
        />
      ))}
    </div>
  );
}

const COIN_SIZE = 20;

type CoinMotion = {
  mode: "rest" | "held" | "flying";
  x: number;
  y: number;
  angle: number;
};

// A coin to pick up and throw: it flies with the flick's speed, spinning,
// bounces off the floor with less energy each time, off the stage's sides and
// top, slides to a stop and settles flat. A click without a drag selects its
// conversation; with reduced motion a dropped coin settles at once.
function FloorCoin({
  item,
  home,
  resting,
  onSettle,
  thrown,
  launched,
  floor,
  half,
  selected,
  clientMatch,
  onSelect,
  origin,
  drop
}: {
  item:
    | FloorCoinsInput["conversations"][number]
    | FloorCoinsInput["rolls"][number];
  home: CoinSpot;
  resting: Map<string, CoinSpot>;
  onSettle: (key: string, spot: CoinSpot) => void;
  launched?: (key: string) => void;
  // Appeared after load: thrown out of its AI Client's key.
  thrown?: boolean;
  floor: number;
  half: number;
  selected: boolean;
  clientMatch?: boolean;
  onSelect: (direct: boolean) => void;
  origin?: { x: number; y: number } | undefined;
  drop?: CoinDrop | undefined;
}) {
  const packed = "coins" in item;
  const spotKey = packed ? rollKey(item.id) : item.key;
  const feel = packed ? HEAVY : LIGHT;
  const reduced = useReducedMotion();
  const ref = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLSpanElement>(null);
  // A title wider than the tooltip is cut off with an ellipsis and, while the
  // tooltip is up, slides to show the rest (not under reduced motion).
  // When the tooltip last opened, for how long ago the Conversation was
  // active; it is read again each time the tooltip opens.
  const [tipAt, setTipAt] = useState(() => Date.now());
  const measureTitle = () => {
    if (packed) return;
    setTipAt(Date.now());
    requestAnimationFrame(() => {
      const label = title.current;
      if (!label) return;
      const overflow = label.scrollWidth - label.clientWidth;
      if (overflow > 0 && !reduced)
        label.style.setProperty("--marquee", `-${overflow + 4}px`);
      else label.style.removeProperty("--marquee");
    });
  };
  const [flight, setFlight] = useState<CoinMotion | null>(null);
  // How far up the resting band this coin lies; it lands on this lane.
  const lane = home.lane;
  // A running flight uses the latest bounds without restarting its frame loop.
  const bounds = useRef({ half, lane, home });
  useLayoutEffect(() => {
    bounds.current = { half, lane, home };
  }, [half, lane, home]);
  const motion: CoinMotion = flight ?? {
    mode: "rest",
    x: home.x,
    y: lane,
    angle: 0
  };
  const body = useRef({ x: 0, y: 0, angle: 0, vx: 0, vy: 0, spin: 0 });
  const samples = useRef<{ t: number; x: number; y: number }[]>([]);
  const start = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  // Grabbed while still moving: letting go without a drag must resume it.
  const caught = useRef(false);
  const frame = useRef(0);
  // When the coin last took off, so Kin watch the newest throw.
  const flown = useRef(0);
  const ceiling = useRef(400);
  // Taken into a Project: it shrinks away until the list catches up.
  const [absorbed, setAbsorbed] = useState(false);
  const alive = useRef(true);
  const over = useRef<DropTarget | null>(null);
  const arming = useRef(0);
  const dropRef = useRef(drop);
  dropRef.current = drop;
  // Tracks the Kin under a held coin; it arms after COIN_DROP_ARM_MS there.
  const hover = (id: string | null) => {
    if ((over.current?.id ?? null) === id) return;
    window.clearTimeout(arming.current);
    over.current = id ? { id, armed: false } : null;
    dropRef.current?.onTarget(over.current);
    if (!id) return;
    arming.current = window.setTimeout(() => {
      if (over.current?.id !== id) return;
      over.current = { id, armed: true };
      dropRef.current?.onTarget(over.current);
    }, COIN_DROP_ARM_MS);
  };
  useLayoutEffect(() => {
    // Full inventory can reset the map while preview coins remain mounted.
    const previous = resting.get(spotKey);
    if (
      !thrown &&
      !flight &&
      (!previous || previous.frontOffset !== home.frontOffset)
    )
      resting.set(spotKey, home);
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      cancelAnimationFrame(frame.current);
      window.clearTimeout(arming.current);
      if (over.current) dropRef.current?.onTarget(null);
    };
  }, []);

  const toStage = (clientX: number, clientY: number) => {
    const rect = ref.current?.parentElement?.getBoundingClientRect();
    if (!rect) return null;
    ceiling.current = Math.max(lane + 60, rect.height - floor - COIN_SIZE);
    return {
      x: clientX - (rect.left + rect.width / 2),
      y: rect.bottom - floor - clientY - COIN_SIZE / 2
    };
  };
  const settle = () => {
    const { half, lane, home } = bounds.current;
    // Come to rest in the nearest gap, nudging sideways off a neighbour.
    const others = [...resting]
      .filter(([key]) => key !== spotKey)
      .map(([, spot]) => spot);
    const x = Math.max(-half, Math.min(half, body.current.x));
    onSettle(spotKey, nearestLanding({ ...home, x, lane }, half, others));
    setFlight(null);
  };
  const fly = () => {
    let last = performance.now();
    flown.current = last;
    // A roll released in the foreground glides back into its lane while
    // its horizontal momentum and bounce play out.
    const offset = Math.min(0, body.current.y - bounds.current.lane);
    const started = last;
    body.current.y -= offset;
    const step = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.032);
      last = now;
      const { half, lane } = bounds.current;
      const coin = body.current;
      const depth = offset * Math.max(0, 1 - (now - started) / 180) ** 2;
      coin.vy -= GRAVITY * dt;
      coin.x += coin.vx * dt;
      coin.y += coin.vy * dt;
      coin.angle += coin.spin * dt;
      if (Math.abs(coin.x) > half) {
        coin.x = Math.sign(coin.x) * half;
        coin.vx = -coin.vx * WALL_BOUNCE;
      }
      if (coin.y > ceiling.current) {
        coin.y = ceiling.current;
        coin.vy = -Math.abs(coin.vy) * WALL_BOUNCE;
      }
      if (coin.y <= lane) {
        coin.y = lane;
        if (coin.vy < -BOUNCE_SPEED) {
          // Each bounce keeps less energy and slows the spin.
          coin.vy = -coin.vy * feel.bounce;
          coin.vx *= 0.8;
          coin.spin *= 0.6;
        } else {
          // Sliding: friction slows it and the spin dies away.
          const keep = Math.max(0, 1 - feel.friction * dt);
          coin.vy = 0;
          coin.vx *= keep;
          coin.spin *= keep;
          if (!depth && Math.abs(coin.vx) < STOP_SPEED) {
            settle();
            return;
          }
        }
      }
      setFlight({
        mode: "flying",
        x: coin.x,
        y: coin.y + depth,
        angle: coin.angle
      });
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  };

  // A coin caught mid-air and let go without a drag falls on again.
  const resumeCaught = () => {
    if (!caught.current) return;
    caught.current = false;
    body.current = { ...body.current, vx: 0, vy: 0, spin: 0 };
    if (reduced) settle();
    else fly();
  };
  // Released coins scatter from the roll. New arrivals start at their AI Client key.
  useLayoutEffect(() => {
    if (packed || (!thrown && !origin)) return;
    launched?.(spotKey);
    if (reduced) {
      resting.set(spotKey, home);
      return;
    }
    const key =
      !origin &&
      document
        .querySelector(`.v1-home-keycap[data-client="${item.client ?? ""}"]`)
        ?.getBoundingClientRect();
    const stage = ref.current?.parentElement?.getBoundingClientRect();
    if (!stage) return;
    ceiling.current = Math.max(lane + 60, stage.height - floor - COIN_SIZE);
    const startPoint = origin
      ? { x: origin.x, y: origin.y - floor - COIN_SIZE / 2 }
      : key
        ? toStage(key.left + key.width / 2, key.bottom)
        : { x: 0, y: ceiling.current };
    if (!startPoint) return;
    const heading = Math.random() * Math.PI * 2;
    const speed = origin
      ? 420 + Math.random() * 360
      : 600 + Math.random() * 800;
    body.current = {
      x: Math.max(-half, Math.min(half, startPoint.x)),
      y: Math.max(0, Math.min(ceiling.current, startPoint.y)),
      angle: 0,
      vx: Math.cos(heading) * speed,
      vy: origin ? 260 + Math.random() * 320 : Math.sin(heading) * speed,
      spin: (Math.random() < 0.5 ? -1 : 1) * (600 + Math.random() * 900)
    };
    setFlight({ mode: "flying", ...body.current });
    fly();
    // Thrown once, when the coin first appears.
  }, []);
  // Anything that ends a drag (button up, the browser cancelling it, or the
  // pointer capture being taken away by a re-render) is a release: the coin
  // carries on with the velocity it was dragged at. Only a real button up
  // (`committed`) over a ready Kin adds the Conversation to its Project.
  const release = (time: number, committed: boolean) => {
    if (!start.current) return;
    start.current = null;
    stopWindow.current?.();
    if (!dragged.current) return resumeCaught();
    const target = over.current;
    hover(null);
    if (committed && drop && target?.armed) {
      // Let go over a Kin that has waited its turn: add it at once.
      setAbsorbed(true);
      void drop
        .onDrop(spotKey, target.id)
        .catch(() => false)
        .then((added) => {
          if (added || !alive.current) return;
          // Not added: the coin drops back onto the floor.
          setAbsorbed(false);
          body.current = { ...body.current, vx: 0, vy: 0, spin: 0 };
          if (reduced) settle();
          else fly();
        });
      return;
    }
    if (reduced) {
      settle();
      return;
    }
    const { vx, vy } = throwVelocity(samples.current, time, feel);
    const coin = body.current;
    coin.vx = vx;
    coin.vy = vy;
    coin.spin = (vx * feel.spin * 180) / Math.PI;
    fly();
  };
  // Window-level listeners call the latest release, not a stale render's.
  const releaseRef = useRef(release);
  releaseRef.current = release;
  const stopWindow = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWindow.current?.(), []);

  // Loose Conversations carry no turn count, so every floor coin is the
  // middle weight.
  const coinLook: CoinLook = packed
    ? rollLook(item)
    : {
        client: item.client,
        turns: 24,
        age: item.age
      };

  return (
    <button
      ref={ref}
      type="button"
      className={
        packed ? "v1-home-roll v1-coin-host" : "v1-home-floor-coin v1-coin-host"
      }
      data-coin-group={packed ? item.id : undefined}
      data-coin-conversation={packed ? undefined : spotKey}
      data-back={home.back}
      data-client-match={clientMatch || undefined}
      data-motion={absorbed ? "absorbed" : motion.mode}
      data-flown={flown.current || undefined}
      style={
        {
          "--coin-x": `calc(50% + ${motion.x}px)`,
          "--coin-y": `${floor + motion.y}px`,
          "--coin-angle": `${motion.angle}deg`,
          "--coin-depth": Math.min(lane / COIN_LANE_DEPTH, 1),
          "--coin-offset": `${motion.x}px`,
          // Coins nearer the front lie over those behind.
          zIndex:
            motion.mode === "rest" ? Math.max(1, 100 - Math.round(lane)) : 150
        } as CSSProperties
      }
      aria-label={packed ? rollLabel(item) : `Select ${item.title}`}
      aria-pressed={selected}
      data-selected={selected ? "" : undefined}
      onPointerEnter={measureTitle}
      onFocus={measureTitle}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        cancelAnimationFrame(frame.current);
        caught.current = motion.mode !== "rest";
        // Catching a coin mid-air holds it where it is.
        body.current = {
          x: motion.x,
          y: motion.y,
          angle: motion.angle,
          vx: 0,
          vy: 0,
          spin: 0
        };
        start.current = { x: event.clientX, y: event.clientY };
        dragged.current = false;
        samples.current = [
          { t: event.timeStamp, x: event.clientX, y: event.clientY }
        ];
        event.currentTarget.setPointerCapture?.(event.pointerId);
        stopWindow.current?.();
        const pointerId = event.pointerId;
        const onWindowEnd = (windowEvent: PointerEvent) => {
          if (windowEvent.pointerId === pointerId)
            releaseRef.current(
              windowEvent.timeStamp,
              windowEvent.type === "pointerup"
            );
        };
        window.addEventListener("pointerup", onWindowEnd);
        window.addEventListener("pointercancel", onWindowEnd);
        stopWindow.current = () => {
          window.removeEventListener("pointerup", onWindowEnd);
          window.removeEventListener("pointercancel", onWindowEnd);
          stopWindow.current = null;
        };
      }}
      onPointerMove={(event) => {
        if (!start.current) return;
        if (
          !dragged.current &&
          Math.hypot(
            event.clientX - start.current.x,
            event.clientY - start.current.y
          ) < DRAG_START
        )
          return;
        dragged.current = true;
        const point = toStage(event.clientX, event.clientY);
        if (!point) return;
        samples.current = [
          ...samples.current,
          ...coalesced(event.nativeEvent).map((sample) => ({
            t: sample.timeStamp,
            x: sample.clientX,
            y: sample.clientY
          }))
        ];
        // Keep by elapsed time, not count: a 1,000 Hz mouse delivers a
        // quarter second of movement in hundreds of samples.
        const newest = samples.current.at(-1)!.t;
        samples.current = samples.current.filter(
          (sample) => newest - sample.t <= SAMPLE_WINDOW_MS
        );
        const coin = body.current;
        coin.x = Math.max(
          -half,
          Math.min(half, coin.x + (point.x - coin.x) * feel.follow)
        );
        coin.y = Math.max(
          0,
          Math.min(ceiling.current, coin.y + (point.y - coin.y) * feel.follow)
        );
        coin.angle = 0;
        setFlight({ mode: "held", x: coin.x, y: coin.y, angle: 0 });
        if (drop)
          hover(
            document
              .elementsFromPoint?.(event.clientX, event.clientY)
              .map((element) =>
                element.closest<HTMLElement>("[data-drop-project]")
              )
              .find(Boolean)?.dataset.dropProject ?? null
          );
      }}
      onPointerUp={(event) => release(event.timeStamp, true)}
      onPointerCancel={(event) => release(event.timeStamp, false)}
      onLostPointerCapture={(event) => release(event.timeStamp, false)}
      onClick={(event) => {
        // A drag ends with a click; only a plain click selects.
        if (dragged.current) {
          dragged.current = false;
          event.preventDefault();
          return;
        }
        onSelect(event.detail === 2);
      }}
    >
      {packed ? (
        <>
          <CoinFace look={coinLook} />
          {motion.mode === "rest" && (
            <CoinTip client={null} title={rollLabel(item)} />
          )}
        </>
      ) : (
        <>
          {/* Lying on the floor, standing to face you when hovered; held or
          thrown, it stands and shows its face. */}
          {motion.mode === "rest" && !absorbed ? (
            <RestingCoin look={coinLook} vectorSize={20} />
          ) : (
            <CoinFace
              look={{
                ...coinLook,
                pose: "standing",
                tumble: (motion.angle * Math.PI) / 180
              }}
              vectorSize={20}
            />
          )}
          {/* The coin carries the client's mark; the tooltip carries the title. */}
          <span className="v1-home-floor-tip" role="tooltip">
            {item.client && (
              <span className="v1-home-floor-client" aria-hidden="true">
                <AiClientLogo id={item.client} />
              </span>
            )}
            <span className="v1-home-floor-title" ref={title}>
              {item.title}
            </span>
            <span className="v1-home-floor-ago">
              {formatHomeAgo(item.latestAt, tipAt)}
            </span>
          </span>
        </>
      )}
    </button>
  );
}

// Tells which loose Conversations arrived after Home loaded, once each. Like
// the Project coins it keeps a baseline even while the floor is empty, and
// counts a Conversation by all of its keys so a draft getting its permanent
// key stays where it was.
function useLooseArrivals(
  loose: readonly HomeLooseConversation[],
  loaded: boolean,
  scope: string | null
): Pick<FloorCoinsInput, "thrown" | "launched" | "resting"> {
  // Where coins lie lives here, not in the floor, so a coin that has landed
  // stays put when the stage changes under it and the floor remounts.
  const resting = useRef(new Map<string, CoinSpot>());
  const state = useRef<{
    scope: string;
    seen: Set<string>;
    thrown: Set<string>;
  } | null>(null);
  const launched = useCallback(
    (key: string) => state.current?.thrown.delete(key),
    []
  );
  if (!loaded || !scope) {
    state.current = null;
    resting.current.clear();
    return { thrown: NO_KEYS, launched, resting: resting.current };
  }
  const baseline = state.current?.scope !== scope;
  const current = baseline
    ? { scope, seen: new Set<string>(), thrown: new Set<string>() }
    : state.current!;
  if (baseline) resting.current.clear();
  state.current = current;
  for (const conversation of loose) {
    const keys = [conversation.key, ...(conversation.aliases ?? [])];
    if (!baseline && !keys.some((key) => current.seen.has(key)))
      current.thrown.add(conversation.key);
    for (const key of keys) current.seen.add(key);
  }
  return { thrown: current.thrown, launched, resting: resting.current };
}
const NO_KEYS: ReadonlySet<string> = new Set();

function useConversationCoins(
  conversations: readonly HomeConversation[] | undefined,
  scope: string | null
) {
  const reduced = useReducedMotion();
  const layer = useRef<HTMLDivElement>(null);
  const previous = useRef<{ scope: string; seen: Set<string> } | null>(null);
  const nextKey = useRef(0);
  const [coins, setCoins] = useState<Coin[]>([]);
  const [, refreshTargets] = useState(0);
  useEffect(() => {
    const root = layer.current?.parentElement;
    if (!root) return;
    const observer = new MutationObserver((records) => {
      if (
        records.some((record) =>
          [...record.addedNodes].some(
            (node) =>
              node instanceof HTMLElement &&
              (node.matches(
                "[data-coin-project], .v1-pixelkin, .v1-home-keycap, .v1-home-stage"
              ) ||
                node.querySelector(
                  "[data-coin-project], .v1-pixelkin, .v1-home-keycap, .v1-home-stage"
                ))
          )
        )
      )
        refreshTargets((value) => value + 1);
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  });
  useEffect(() => {
    if (!scope || !conversations) {
      previous.current = null;
      setCoins((current) => (current.length ? [] : current));
      return;
    }
    if (reduced) setCoins((current) => (current.length ? [] : current));
    const before = previous.current;
    if (before && before.scope !== scope)
      setCoins((current) => (current.length ? [] : current));
    const seen = before?.scope === scope ? before.seen : new Set<string>();
    const fresh: HomeConversation[] = [];
    const baseline = !before || before.scope !== scope;
    const cutoff = Date.now() - ARRIVAL_WINDOW_MS;
    for (const conversation of conversations) {
      const aliases = [conversation.key, ...conversation.aliases];
      if (
        baseline ||
        reduced ||
        aliases.some((key) => seen.has(key)) ||
        (conversation.latestAt !== undefined &&
          !(Date.parse(conversation.latestAt) >= cutoff))
      ) {
        for (const key of aliases) seen.add(key);
      } else fresh.push(conversation);
    }
    previous.current = { scope, seen };
    const root = layer.current?.parentElement;
    if (baseline || reduced || !root || !layer.current) return;
    const origin = layer.current.getBoundingClientRect();
    const launched: Coin[] = [];
    for (const conversation of fresh) {
      if (
        [conversation.key, ...conversation.aliases].some((key) => seen.has(key))
      ) {
        for (const key of [conversation.key, ...conversation.aliases])
          seen.add(key);
        continue;
      }
      if (!conversation.client) {
        for (const key of [conversation.key, ...conversation.aliases])
          seen.add(key);
        continue;
      }
      const source = root
        .querySelector(`.v1-home-keycap[data-client="${conversation.client}"]`)
        ?.getBoundingClientRect();
      if (!source) continue;
      // A shared Conversation flies once, towards the Kin that has the
      // visible landing spot.
      const destination = Array.from(
        root.querySelectorAll<HTMLElement>(".v1-home-project-coin")
      )
        .find((button) => button.dataset.coinConversation === conversation.key)
        ?.closest<HTMLElement>("[data-coin-field]")?.dataset.coinField;
      const target = Array.from(
        root.querySelectorAll<HTMLElement>("[data-coin-project]")
      )
        .find((element) =>
          destination
            ? element.dataset.coinProject === destination
            : conversation.projectIds.includes(
                element.dataset.coinProject ?? ""
              )
        )
        ?.querySelector(".v1-pixelkin")
        ?.getBoundingClientRect();
      if (conversation.projectIds.length && !target) continue;
      // Loose Conversations are thrown as floor coins, not flown to a Kin.
      if (!target) {
        for (const key of [conversation.key, ...conversation.aliases])
          seen.add(key);
        continue;
      }
      for (const key of [conversation.key, ...conversation.aliases])
        seen.add(key);
      launched.push({
        key: ++nextKey.current,
        from: {
          x: source.left + source.width / 2 - origin.left,
          y: source.bottom - origin.top
        },
        to: {
          x: target.left + target.width / 2 - origin.left,
          y: target.top + target.height * 0.35 - origin.top
        },
        client: conversation.client,
        conversationKey: conversation.key
      });
    }
    if (launched.length) setCoins((current) => [...current, ...launched]);
  });
  return (
    <div className="v1-home-coins" ref={layer} aria-hidden="true">
      {coins.slice(0, MAX_CONCURRENT_COINS).map((coin) => (
        <FlyingCoin
          key={coin.key}
          coin={coin}
          onDone={() =>
            setCoins((current) =>
              current.filter((item) => item.key !== coin.key)
            )
          }
        />
      ))}
    </div>
  );
}

function IngestionProgress({ ingestion }: { ingestion: HomeIngestion }) {
  const [showSkipped, setShowSkipped] = useState(false);
  const total = ingestion.selected;
  const partial = ingestion.clients.reduce(
    (sum, client) => sum + (client.partial ?? 0),
    0
  );
  const skipped = ingestion.clients.reduce(
    (sum, client) => sum + client.skipped,
    0
  );
  const activity = ingestion.clients.flatMap((client) =>
    client.activity ? [client.activity] : []
  );
  const recordsRead = activity.reduce((sum, item) => sum + item.recordsRead, 0);
  const embedded = activity.reduce((sum, item) => sum + item.embedded, 0);
  const eligible = activity.reduce((sum, item) => sum + item.eligible, 0);
  const { indexing } = ingestion;
  const progressCount = indexing
    ? indexing.indexed + partial + skipped
    : ingestion.finished;
  const progressLabel = indexing
    ? historyIndexingLine(indexing, total)
    : total === null
      ? `${ingestion.finished} found conversations processed`
      : `${ingestion.finished} of ${total} found conversations processed`;
  const percent =
    total && total > 0
      ? Math.min(100, Math.round((100 * progressCount) / total))
      : null;
  return (
    <div className="v1-home-progress">
      {activity.length > 0 && (
        <>
          <span className="v1-home-progress-label">
            Reading history · {recordsRead.toLocaleString()} records read
          </span>
          <span className="v1-home-progress-label">
            Making memories searchable · {embedded.toLocaleString()} of{" "}
            {eligible.toLocaleString()} items indexed so far
          </span>
        </>
      )}
      <div
        role="progressbar"
        aria-label={
          indexing ? "Recent history indexing" : "Recent history processed"
        }
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={progressLabel}
        className="v1-home-progress-track"
        data-indeterminate={percent === null || undefined}
      >
        <span style={{ width: `${percent ?? 30}%` }} />
      </div>
      <span className="v1-home-progress-label">
        {progressLabel}
        {partial > 0 && ` · ${partial} partially imported`}
        {skipped > 0 ? (
          <>
            {" "}
            · {skipped} skipped{" "}
            <span
              className="v1-home-skip-help"
              onMouseEnter={() => setShowSkipped(true)}
              onMouseLeave={(event) => {
                if (!event.currentTarget.contains(document.activeElement))
                  setShowSkipped(false);
              }}
            >
              <button
                type="button"
                aria-label="Why conversations are skipped"
                aria-expanded={showSkipped}
                aria-describedby={
                  showSkipped ? "v1-home-skip-explanation" : undefined
                }
                onFocus={() => setShowSkipped(true)}
                onBlur={() => setShowSkipped(false)}
                onClick={() => setShowSkipped(true)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setShowSkipped(false);
                }}
              >
                ?
              </button>
              {showSkipped && (
                <span id="v1-home-skip-explanation" role="tooltip">
                  Koed may skip a conversation it can’t safely process, such as
                  one containing a record that is too large or invalid.
                </span>
              )}
            </span>
          </>
        ) : null}
      </span>
    </div>
  );
}

// Non-blocking problems stay out of the way: a chip that opens the list.
// AI Client problems are left to their keycaps.
function HomeWarnings({
  problems,
  statusStore
}: {
  problems: readonly HomeProblem[];
  statusStore: DesktopStatusStore;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(root, open, () => setOpen(false));
  if (!problems.length) return null;
  return (
    <div className="v1-home-warnings" ref={root}>
      <button
        type="button"
        className="v1-home-chip"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="v1-home-dot" aria-hidden="true" />
        {problems.length === 1
          ? `Check ${problems[0]!.title}`
          : `${problems.length} things to check`}
      </button>
      {open && (
        <ProblemList
          problems={problems}
          primary={null}
          statusStore={statusStore}
          compact
        />
      )}
    </div>
  );
}

type HomeAgent = { name: string; look: AgentLook; gradientTop?: string };

export function HomeOnboarding({
  agent,
  phase,
  outgoing,
  warnings,
  statusStore,
  onStartTour,
  onSkipTour,
  skipError
}: {
  agent: HomeAgent;
  phase: HomeOnboardingPhase;
  outgoing: boolean;
  warnings: readonly HomeProblem[];
  statusStore: DesktopStatusStore;
  onStartTour: () => void;
  onSkipTour: () => Promise<void>;
  skipError: boolean;
}) {
  const { spin, handlers } = useKinSpins()("onboarding");
  const [hop, setHop] = useState(0);
  const ready = phase === "ready";
  return (
    <section
      className="v1-home-onboarding"
      data-phase={phase}
      data-outgoing={outgoing || undefined}
      inert={outgoing || undefined}
    >
      <HomeWarnings problems={warnings} statusStore={statusStore} />
      <div className="v1-kin-spot" aria-hidden="true" />
      <Button
        className="v1-home-onboarding-kin"
        variant="ghost"
        aria-label={`Make ${agent.name} hop. Drag sideways to spin.`}
        title="Click to hop or drag to spin"
        {...handlers}
        onClickCapture={(event) => {
          if (event.detail) handlers.onClickCapture(event);
        }}
        onClick={() => setHop((value) => value + 1)}
      >
        <Pixelkin
          {...agent}
          size={280}
          fit={0.86}
          presentation="stage"
          motion="unfocused"
          expression="happy"
          spin={spin}
          hopKey={hop}
        />
      </Button>
      <h1 aria-live="polite">
        {ready ? "Home is ready" : "Getting Home ready"}
      </h1>
      <p>
        {ready
          ? "Take a quick tour to find and organize your conversations."
          : "I’ll show you around when your first Conversation is ready."}
      </p>
      {ready ? (
        <div className="v1-home-onboarding-actions">
          <Button size="sm" onClick={onStartTour}>
            Start tour
          </Button>
          <Button
            className="v1-home-onboarding-skip"
            size="xs"
            variant="link"
            onClick={() => void onSkipTour()}
          >
            skip tour
          </Button>
          {skipError && (
            <p role="alert">Koed couldn’t save your choice. Try again.</p>
          )}
        </div>
      ) : (
        <Badge
          className="v1-home-onboarding-status"
          variant="outline"
          role="status"
        >
          <Spinner aria-hidden="true" role={undefined} strokeWidth={1.75} />
          {phase === "preparing"
            ? "Looking for past Conversations"
            : "Making conversations searchable"}
        </Badge>
      )}
    </section>
  );
}

export type HomeProps = {
  view: HomeView | { kind: "installing" };
  recall?: HomeRecall;
  statusError?: string | null;
  showStageHost?: boolean;
  clients: readonly HomeClient[];
  entries: readonly HomeProjectEntry[];
  agent: HomeAgent;
  statusStore: DesktopStatusStore;
  onOpenProject: (projectId: string) => void;
  onOpenRecall?: (taskId: string) => void;
  onOpenAiClient?: OpenAiClient;
  looseConversations?: readonly HomeLooseConversation[];
  preview?: HomePreview;
  conversations?: readonly HomeConversation[];
  inventory?: readonly DesktopProject[];
  activityReady?: boolean;
  conversationScope?: string | null;
  onOpenConversation?: (key: string, projectId?: string) => void;
  // Adds a floor coin's conversation to a Project; true once it is added.
  onDropConversation?: (key: string, projectId: string) => Promise<boolean>;
};

// Connecting removes the action and can switch Home to the import screen.
// Keep the sign-in dialog mounted across both changes.
export function Home(props: HomeProps) {
  const [profileOpen, setProfileOpen] = useState(false);
  const close = () => setProfileOpen(false);
  return (
    <>
      <HomeContent {...props} onProfile={() => setProfileOpen(true)} />
      {profileOpen && (
        <AntigravityProfileDialog
          open
          statusStore={props.statusStore}
          onClose={close}
        />
      )}
    </>
  );
}

function HomeContent(home: HomeProps & { onProfile: () => void }) {
  const {
    view,
    recall,
    clients,
    entries,
    agent,
    statusStore,
    onProfile,
    onOpenProject,
    onOpenRecall,
    onOpenAiClient,
    looseConversations = [],
    onDropConversation,
    conversations,
    conversationScope = "home",
    statusError = null,
    showStageHost = true
  } = home;
  const now = useNow(30_000);
  const { surface, floor } = useHomeFloor(home, now);
  const arrivals = useLooseArrivals(
    looseConversations,
    conversations !== undefined,
    conversationScope
  );
  const floorCoins = { ...floor, ...arrivals };
  const conversationCoins = useConversationCoins(
    conversations,
    conversationScope
  );
  const installing = view.kind === "installing";
  if (installing || view.kind === "loading" || view.kind === "ingesting") {
    const ingestion = view.kind === "ingesting" ? view.ingestion : null;
    const stalled =
      ingestion?.clients
        .filter((client) => client.stuck)
        .map(({ name }) => name) ?? [];
    return (
      <section className="v1-home" data-mood="loading" aria-busy="true">
        {view.kind === "ingesting" && (
          <>
            <HomeWarnings problems={view.warnings} statusStore={statusStore} />
          </>
        )}
        <div className="v1-home-stage v1-home-startup">
          <div className="v1-home-startup-copy" role="status">
            <h1>
              {installing
                ? "Restarting Koed…"
                : "Making room for your Projects"}
            </h1>
            <p className="v1-home-sub">
              {installing
                ? "Local services are paused while the update installs."
                : stalled.length
                  ? `${stalled.join(" and ")} history has stalled, so ${agent.name} keeps retrying. Projects still appear as they’re found.`
                  : "Your stage will be ready in a moment."}
            </p>
          </div>
          <div className="v1-home-startup-spinner">
            <Spinner className="v1-home-spinner" strokeWidth={1.25} />
          </div>
          {ingestion ? (
            <div
              className="v1-home-startup-progress"
              title="Historical Conversations are imported newest first."
            >
              <IngestionProgress ingestion={ingestion} />
            </div>
          ) : (
            <div className="v1-home-startup-caption" aria-hidden="true">
              <span />
              <span />
            </div>
          )}
        </div>
      </section>
    );
  }
  if (view.kind === "attention")
    return (
      <section className="v1-home" data-mood="attention">
        <div className="v1-home-stage v1-home-recovery">
          <div
            className="v1-home-recovery-kin"
            role={showStageHost ? "img" : undefined}
            aria-label={
              showStageHost ? `${agent.name} looks concerned` : undefined
            }
          >
            {showStageHost && (
              <Pixelkin
                look={agent.look}
                gradientTop={agent.gradientTop}
                size={290}
                presentation="stage"
                expression="sad"
              />
            )}
            {showStageHost && (
              <span className="v1-home-recovery-shadow" aria-hidden="true" />
            )}
          </div>
          <div className="v1-home-caption">
            <h1>{agent.name} needs a hand</h1>
            <p className="v1-home-sub">
              Your Projects can’t load until this is sorted.
              <br />
              Nothing has been lost.
            </p>
            <ProblemList
              problems={view.problems}
              primary={view.primary}
              statusStore={statusStore}
            />
            {statusError && (
              <p className="v1-home-recovery-error" role="alert">
                {statusError}
              </p>
            )}
          </div>
        </div>
      </section>
    );
  const warnings = (
    <HomeWarnings problems={view.warnings} statusStore={statusStore} />
  );
  // The next step on an empty stage is connecting a detected client.
  const connectable = clients
    .filter(({ state }) => state === "detected")
    .slice(0, 2);
  const keycaps = (
    <Keycaps
      clients={clients}
      floor={floor}
      statusStore={statusStore}
      onProfile={onProfile}
      onOpen={onOpenAiClient}
    />
  );
  if (view.kind === "empty")
    return (
      <section {...surface} className="v1-home" data-mood="empty">
        {warnings}
        <SoloStage
          agent={agent}
          recall={recall}
          onOpenRecall={onOpenRecall}
          keycaps={keycaps}
          expression="neutral"
          label="No Projects yet"
          showStageHost={showStageHost}
          floorCoins={floorCoins}
          caption={
            <>
              <h1>A quiet stage, for now</h1>
              <p className="v1-home-sub">
                {view.ingestion
                  ? historySummariesPending(view.ingestion)
                    ? "Your imported Conversations are searchable. LCM Summaries are still pending."
                    : `${agent.name} is making your Conversations searchable. You can find them in the sidebar as they’re ready.`
                  : clients.some(({ state }) => state !== "detected")
                    ? `${agent.name} is ready, but there’s no history to learn from yet. Projects appear here as you work with your AI Clients.`
                    : `${agent.name} is ready. Connect an AI Client and your Projects appear here as you work.`}
              </p>
              {connectable.length > 0 && (
                <div className="v1-home-actions">
                  {connectable.map((client, index) => (
                    <ClientAction
                      key={client.id}
                      onOpen={onOpenAiClient}
                      client={client}
                      statusStore={statusStore}
                      onProfile={onProfile}
                      variant={index === 0 ? "primary" : "secondary"}
                      label={`Connect ${client.name}`}
                    />
                  ))}
                </div>
              )}
            </>
          }
        />
        {conversationCoins}
      </section>
    );
  return (
    <section {...surface} className="v1-home" data-mood="projects">
      {warnings}
      <ProjectsStage
        recall={recall}
        onOpenRecall={onOpenRecall}
        floorCoins={floorCoins}
        keycaps={keycaps}
        entries={entries}
        now={now}
        onOpenProject={onOpenProject}
        {...(onDropConversation ? { onDropConversation } : {})}
        caption={null}
      />
      {conversationCoins}
    </section>
  );
}
