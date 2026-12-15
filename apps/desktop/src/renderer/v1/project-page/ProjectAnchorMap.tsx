import { rollLabel, rollLook, RollDetails } from "../coin/RollDetails.js";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from "react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@koed-labs/ui";
import { Folder, GitFork, Layers, Power } from "lucide-react";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import type { PixelkinCuriosity } from "../pixelkin/stage.js";
import { projectKinLook } from "../pixelkin/agent-kin.js";
import { useKinSpin } from "../pixelkin/use-kin-spin.js";
import { conversationActivity } from "../ProjectSidebar.js";
import {
  CoinFace,
  CoinTip,
  RestingCoin,
  type CoinLook
} from "../coin/ConversationCoin.js";
import {
  buildProjectStage,
  clusterCoins,
  reachedBy,
  removalOutcome,
  type StageCoin,
  type StageMagnet
} from "./project-stage-model.js";
import {
  layoutFloor,
  regionKey,
  type FloorCoin,
  type FloorRegion,
  type FloorRoll
} from "./project-floor-layout.js";
import { ThrowableCoin, type CoinLaunch } from "./ThrowableCoin.js";
import type { SidebarConversation } from "../project-sidebar-model.js";
import "./anchor-map.css";

type Selection =
  | { kind: "anchor"; id: string }
  | { kind: "coin"; sessionId: string }
  | { kind: "roll"; id: string }
  | { kind: "kin" }
  | null;

type OpenChest = { id: string; first: string };

type ReleasedCoin = CoinLaunch & { rollId: string };

function gatherCoin(
  button: HTMLElement,
  target: { x: number; y: number },
  index: number
) {
  const x = button.offsetLeft;
  const y = button.offsetTop;
  const lift = 20 + (index % 5) * 6;
  const arc = Array.from({ length: 9 }, (_, step) => {
    const t = step / 8;
    const height = 4 * lift * t * (1 - t);
    return {
      left: `${x + (target.x - x) * t}px`,
      top: `${y + (target.y - y) * t - height}px`,
      zIndex: 1600
    };
  });
  return button.animate(arc, {
    duration: 420,
    delay: (index % 6) * 24,
    easing: "ease-in-out",
    fill: "both"
  });
}

/** Each Anchor's colour, by its position in the Project's rules: the app's
 * theme colours, so light and dark both stay legible. */
const ANCHOR_COLOURS = [
  "var(--v1-heat-2)",
  "var(--v1-heat-1)",
  "var(--v1-accent-text)",
  "var(--v1-client-claude)",
  "var(--v1-client-pi)",
  "var(--v1-heat-4)"
];
/** The Kin's own area, for Conversations added directly. */
const KIN_COLOUR = "var(--v1-project-kin-glow)";
const anchorColour = (magnet: StageMagnet) =>
  ANCHOR_COLOURS[magnet.order % ANCHOR_COLOURS.length]!;

const kindLabel = (magnet: StageMagnet) =>
  magnet.kind === "git" ? "Git Anchor" : "Folder";
/** The last two path segments, enough to tell Folders apart at a glance. */
const shortLabel = (magnet: StageMagnet) =>
  magnet.kind === "folder"
    ? magnet.label
        .split(/[\\/]+/)
        .filter(Boolean)
        .slice(-2)
        .join("/") || magnet.label
    : magnet.label;
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const agoText = (latestAt: string, now: number) => {
  const ago = conversationActivity(latestAt, now);
  return !ago ? "" : ago === "now" ? "just now" : `${ago} ago`;
};

const MIN_STAGE_WIDTH = 640;
const rollRegion = (roll: FloorRoll): FloorRegion =>
  roll.magnetId === null
    ? { kind: "kin" }
    : { kind: "area", id: roll.magnetId };

/** The floor's width, measured before the first paint so coins start in
 * place. */
function useStageWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(960);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = (w: number) => Math.max(MIN_STAGE_WIDTH, Math.round(w));
    if (el.clientWidth > 0) setWidth(fit(el.clientWidth));
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0)
        setWidth(fit(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** True for a moment after the removal preview changes, so only those moves
 * animate: a resize or an inventory refresh puts coins straight in place. */
function useMoving(key: string | null) {
  const [moving, setMoving] = useState(false);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setMoving(true);
    const timer = setTimeout(() => setMoving(false), 900);
    return () => clearTimeout(timer);
  }, [key]);
  return moving;
}

const centre = (element: Element) => {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};
// The Project's Kin looks about its floor now and then, as Home's Kin do.
const floorCuriosity: PixelkinCuriosity = {
  lure: () => null,
  interests: (kin) =>
    [
      ...(kin
        .closest(".v1-project-floor")
        ?.querySelectorAll(".v1-project-coin, .v1-project-area-label") ?? [])
    ].map(centre)
};

export function ProjectAnchorMap({
  project,
  rows,
  now,
  onOpen,
  renderConversationPreview,
  onPreviewSessionChange,
  onProjectSettings
}: {
  project: DesktopProject;
  rows: readonly SidebarConversation[];
  now: number;
  onOpen: (row: SidebarConversation) => void;
  renderConversationPreview: (row: SidebarConversation) => ReactNode;
  onPreviewSessionChange: (sessionId: string | null) => void;
  onProjectSettings?: ((opener: HTMLElement) => void) | undefined;
}) {
  const conversationsBySession = useMemo(() => {
    const resolved = new Map<string, SidebarConversation>();
    for (const row of rows) {
      for (const alias of row.sourceSessionIds ?? []) resolved.set(alias, row);
    }
    for (const row of rows) if (row.sessionId) resolved.set(row.sessionId, row);
    return resolved;
  }, [rows]);
  const onOpenConversation = (sessionId: string) => {
    const row = conversationsBySession.get(sessionId);
    if (row) onOpen(row);
  };
  const [launches, setLaunches] = useState<ReadonlyMap<string, ReleasedCoin>>(
    () => new Map()
  );
  const [openChest, setOpenChest] = useState<OpenChest | null>(null);
  const [gathering, setGathering] = useState(false);
  const stage = useMemo(
    () =>
      buildProjectStage(
        project,
        new Date(now),
        new Set(launches.keys()),
        openChest?.first
      ),
    // The day boundary only matters across renders hours apart.
    [project, Math.floor(now / 3_600_000), launches, openChest]
  );
  const [selection, setSelection] = useState<Selection>(null);
  const [preview, setPreview] = useState(false);
  const [scrollRef, width] = useStageWidth();
  const magnets = new Map(stage.clusters.map((c) => [c.magnet.id, c.magnet]));
  const selectedMagnet =
    selection?.kind === "anchor" ? magnets.get(selection.id) : undefined;
  const previewId = preview && selectedMagnet ? selectedMagnet.id : null;
  const layout = useMemo(
    () =>
      layoutFloor(stage, width, {
        preview: previewId,
        labelWidth: (id) => {
          const cluster = stage.clusters.find((c) => c.magnet.id === id);
          const magnet = cluster?.magnet;
          // About the label's rendered width: its name in a monospace face
          // beside an icon, or its count line.
          return magnet
            ? Math.min(
                260,
                Math.max(
                  shortLabel(magnet).length * 7.3 + 42,
                  cluster?.rolls.length ? 215 : 150
                )
              )
            : 160;
        }
      }),
    [stage, width, previewId]
  );
  const moving = useMoving(previewId);
  // Where thrown coins came to rest, for this layout of the floor only.
  const floorKey = JSON.stringify([
    width,
    previewId,
    layout.height,
    layout.kinArea,
    [...layout.areas.values()],
    layout.rolls.filter((roll) => roll.magnetId === null).at(-1)?.y
  ]);
  const [rested, setRested] = useState(
    () => new Map<string, { x: number; y: number; key: string }>()
  );
  // The area a held or thrown coin belongs to glows a little brighter.
  const [calling, setCalling] = useState<FloorRegion | null>(null);
  const calls = (id: string | "kin") =>
    !!calling &&
    (calling.kind === "kin"
      ? id === "kin"
      : calling.kind === "area"
        ? calling.id === id
        : calling.ids.includes(id));
  const coins = [
    ...stage.clusters.flatMap(clusterCoins),
    ...stage.pouch,
    ...stage.unsorted
  ];
  const selectedCoin =
    selection?.kind === "coin"
      ? coins.find((c) => c.sessionId === selection.sessionId)
      : undefined;
  const selectedRoll =
    selection?.kind === "roll"
      ? layout.rolls.find((roll) => roll.id === selection.id)
      : undefined;
  const selectedRow =
    selectedCoin && conversationsBySession.get(selectedCoin.sessionId);
  const originalRollId =
    selectedCoin && launches.get(selectedCoin.sessionId)?.rollId;
  const previewSessionId = selectedRow?.sessionId ?? null;
  useEffect(() => {
    onPreviewSessionChange(previewSessionId);
  }, [onPreviewSessionChange, previewSessionId]);

  const coinIdPrefix = useId();
  const nextFocus = useRef<string>(null);
  useLayoutEffect(() => {
    const id = nextFocus.current;
    if (!id) return;
    nextFocus.current = null;
    scrollRef.current?.ownerDocument
      .getElementById(id)
      ?.focus({ preventScroll: true });
  }, [launches, openChest, scrollRef]);

  // The first roll and its closed chest share a floor ID. Restore focus
  // there even if a different roll was loose when the chest closed.
  const toggleChest = (chest: OpenChest | null) => {
    if (gathering) return;
    const target = chest ?? openChest;
    if (target) nextFocus.current = `${coinIdPrefix}-${target.id}`;
    setLaunches(new Map());
    setSelection(null);
    setOpenChest(chest);
  };

  const unroll = (roll: FloorRoll) => {
    if (gathering) return;
    if (roll.kind === "chest") {
      toggleChest({ id: roll.id, first: roll.coins[0]!.sessionId });
      return;
    }
    const moved = rested.get(roll.id);
    const from =
      moved?.key === `${regionKey(rollRegion(roll))}|${floorKey}`
        ? moved
        : roll;
    const origin = { x: from.x, y: from.y };
    scrollRef.current
      ?.querySelector(".v1-project-roll[data-selected]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    nextFocus.current = `${coinIdPrefix}-${roll.coins[0]!.sessionId}`;
    setLaunches(() => {
      // Keep at most one roll unrolled across the whole floor.
      const next = new Map<string, ReleasedCoin>();
      roll.coins.forEach((coin, index) => {
        // Spread around the roll at different speeds and heights.
        const angle = index * Math.PI * (3 - Math.sqrt(5));
        const speed = 360 + (index % 5) * 75;
        next.set(coin.sessionId, {
          rollId: roll.id,
          origin,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed * 0.48,
          vz: 420 + (index % 7) * 45
        });
      });
      return next;
    });
    setSelection(null);
  };

  const rollUp = async (rollId: string, trigger: HTMLElement) => {
    if (gathering) return;
    const remaining = new Map(launches);
    const members = new Set<string>();
    for (const [sessionId, launch] of launches) {
      if (launch.rollId !== rollId) continue;
      members.add(sessionId);
      remaining.delete(sessionId);
    }
    // The floor can shrink or rearrange as a roll replaces its loose coins.
    const packed = buildProjectStage(
      project,
      new Date(now),
      new Set(remaining.keys()),
      openChest?.first
    );
    const destinations = layoutFloor(packed, width).rolls;
    const animations: Animation[] = [];
    const doc = trigger.ownerDocument;
    const animate = !doc.defaultView?.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
    let focusId: string | undefined;
    for (const roll of destinations) {
      const moved = rested.get(roll.id);
      const target =
        moved?.key === `${regionKey(rollRegion(roll))}|${floorKey}`
          ? moved
          : roll;
      for (const coin of roll.coins) {
        if (!members.has(coin.sessionId)) continue;
        focusId ??= `${coinIdPrefix}-${roll.id}`;
        const button = doc.getElementById(`${coinIdPrefix}-${coin.sessionId}`);
        if (animate && button?.animate)
          animations.push(gatherCoin(button, target, animations.length));
      }
    }
    if (animations.length) {
      setGathering(true);
      scrollRef.current
        ?.querySelector(".v1-project-coin[data-selected]")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
      await Promise.allSettled(
        animations.map((animation) => animation.finished)
      );
      for (const animation of animations) animation.cancel();
      setGathering(false);
    }
    if (doc.activeElement === trigger && focusId) nextFocus.current = focusId;
    setSelection((current) =>
      current?.kind === "coin" && members.has(current.sessionId)
        ? null
        : current
    );
    setRested((current) => {
      const next = new Map(current);
      for (const id of members) next.delete(id);
      return next;
    });
    setLaunches(remaining);
  };

  useEffect(() => {
    if (selection?.kind !== "coin" && selection?.kind !== "roll") return;
    const dismiss = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          ".v1-project-coin, .v1-project-roll, .v1-project-map button, .v1-project-map summary, [role=menu], [role=dialog]"
        )
      )
        return;
      setSelection(null);
    };
    document.addEventListener("click", dismiss, true);
    return () => document.removeEventListener("click", dismiss, true);
  }, [selection]);

  // A selection the inventory no longer has (removed, moved) is dropped.
  useEffect(() => {
    if (
      (selection?.kind === "anchor" && !selectedMagnet) ||
      (selection?.kind === "coin" && !selectedCoin) ||
      (selection?.kind === "roll" && !selectedRoll)
    ) {
      setSelection(null);
      setPreview(false);
    }
  }, [selection, selectedMagnet, selectedCoin, selectedRoll]);

  // New activity can move the first Conversation out of this chest.
  useEffect(() => {
    if (
      openChest &&
      !launches.has(openChest.first) &&
      !layout.rolls.some(
        (roll) => roll.id === openChest.id && roll.kind === "roll"
      )
    )
      setOpenChest(null);
  }, [openChest, launches, layout]);

  const select = (next: Selection) => {
    setPreview(false);
    setSelection((current) =>
      JSON.stringify(current) === JSON.stringify(next) ? null : next
    );
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && selection) {
      event.stopPropagation();
      if (preview) setPreview(false);
      else {
        event.currentTarget
          .querySelector<HTMLButtonElement>(
            ".v1-project-area-label[aria-pressed=true], button.v1-project-coin[data-selected], button.v1-project-roll[data-selected]"
          )
          ?.focus({ preventScroll: true });
        setSelection(null);
      }
    }
  };

  const direct = stage.pouch;

  // With an Anchor selected, the Kin looks at its area.
  const lookAt = selectedMagnet && layout.areas.get(selectedMagnet.id);
  const gaze: [number, number] | null = lookAt
    ? [
        Math.max(-1, Math.min(1, (lookAt.cx - layout.kin.x) / (width / 3))),
        Math.max(-1, Math.min(1, (layout.kin.y - lookAt.cy) / layout.height))
      ]
    : null;

  const coinState = (p: FloorCoin) => {
    const { coin } = p;
    const related =
      !selection ||
      (selection.kind === "anchor" &&
        (coin.magnets.includes(selection.id) || !!p.preview)) ||
      (selection.kind === "coin" && selection.sessionId === coin.sessionId) ||
      (selection.kind === "kin" && p.region.kind === "kin");
    const look: CoinLook = {
      client: coin.client,
      membership: p.preview === "leave" ? "outside" : "inside",
      age: coin.age,
      turns: coin.turns
    };
    return { dim: !related, look };
  };

  const kinSelected = selection?.kind === "kin";
  // Drag the Kin sideways to spin it, as on Home.
  const kinSpin = useKinSpin();
  return (
    <div className="v1-project-map" onKeyDown={onKeyDown}>
      <div
        className="v1-project-stage-scroll"
        ref={scrollRef}
        role="region"
        aria-label="Anchor map floor"
        tabIndex={width === MIN_STAGE_WIDTH ? 0 : undefined}
      >
        <section
          className="v1-project-floor"
          inert={gathering}
          data-gathering={gathering ? "" : undefined}
          style={{ width: layout.width, height: layout.height }}
          aria-label={`Anchors and Conversations in ${project.name}`}
          data-moving={moving ? "" : undefined}
        >
          <Glow
            area={layout.kinArea}
            colour={KIN_COLOUR}
            selected={kinSelected}
            dim={!!selection && !kinSelected}
            calling={calls("kin")}
          />
          {stage.clusters.map(({ magnet }) => {
            const selected = selectedMagnet?.id === magnet.id;
            return (
              <Glow
                key={magnet.id}
                area={layout.areas.get(magnet.id)!}
                colour={anchorColour(magnet)}
                selected={selected}
                dim={!!selection && !selected}
                off={previewId === magnet.id}
                calling={calls(magnet.id)}
              />
            );
          })}

          <div
            className="v1-project-kin"
            style={{ left: layout.kin.x, top: layout.kin.y }}
            aria-hidden="true"
            {...kinSpin.handlers}
            onClick={() => select({ kind: "kin" })}
          >
            <Pixelkin
              presentation="stage"
              look={projectKinLook(
                project.id,
                project.namedProject?.kin,
                project.kinItems
              )}
              size={layout.kin.size}
              gaze={gaze}
              curiosity={floorCuriosity}
              spin={kinSpin.spin}
            />
            <span className="v1-project-kin-shadow" />
          </div>
          <AreaLabel
            at={layout.kinLabel}
            colour={KIN_COLOUR}
            name={project.name}
            detail={
              direct.length
                ? `Added directly · ${direct.length}`
                : stage.unsorted.length
                  ? "Unplaced Conversations"
                  : "Nothing added directly"
            }
            selected={kinSelected}
            label={`${project.name}'s Kin: ${plural(direct.length, "Conversation")} added directly${stage.unsorted.length ? `, ${stage.unsorted.length} without recorded placement` : ""}`}
            onSelect={() => select({ kind: "kin" })}
          />

          {stage.clusters.map((cluster) => {
            const { magnet } = cluster;
            const reach = reachedBy(stage, magnet.id).length;
            const rolled = cluster.rolls.reduce(
              (n, roll) => n + roll.coins.length,
              0
            );
            return (
              <AreaLabel
                key={magnet.id}
                at={layout.labels.get(magnet.id)!}
                colour={anchorColour(magnet)}
                icon={magnet.kind === "git" ? <GitFork /> : <Folder />}
                name={shortLabel(magnet)}
                mono
                detail={
                  previewId === magnet.id
                    ? "Removal preview"
                    : `${plural(reach, "Conversation")}${rolled ? ` · ${rolled} packed` : ""}`
                }
                selected={selectedMagnet?.id === magnet.id}
                label={`${kindLabel(magnet)} ${magnet.label}, ${plural(reach, "Conversation")}`}
                onSelect={() => select({ kind: "anchor", id: magnet.id })}
              />
            );
          })}

          {layout.rolls.map((roll) => {
            const { id } = roll;
            const region = rollRegion(roll);
            const key = `${regionKey(region)}|${floorKey}`;
            const moved = rested.get(id);
            const title = rollLabel(roll);
            const look: CoinLook = {
              ...rollLook(roll),
              ...(roll.magnetId !== null &&
                roll.magnetId === previewId && {
                  membership: "outside" as const
                })
            };
            return (
              <ThrowableCoin
                key={id}
                id={`${coinIdPrefix}-${id}`}
                heavy
                className="v1-project-roll"
                spot={moved?.key === key ? moved : roll}
                home={roll}
                contains={(x, y) => layout.containsRoll(roll.magnetId, x, y)}
                size={layout}
                face={() => <CoinFace look={look} />}
                tip={<CoinTip client={null} title={title} />}
                label={title}
                selected={selectedRoll?.id === id}
                dim={
                  !!selection &&
                  selectedRoll?.id !== id &&
                  !(
                    selection.kind === "anchor" &&
                    selection.id === roll.magnetId
                  )
                }
                onSelect={() => select({ kind: "roll", id })}
                onRest={(x, y) =>
                  setRested((current) =>
                    new Map(current).set(id, { x, y, key })
                  )
                }
                onAway={(away) => setCalling(away ? region : null)}
              />
            );
          })}

          {layout.coins.map((p) => {
            const state = coinState(p);
            const key = `${regionKey(p.region)}|${floorKey}`;
            const moved = rested.get(p.coin.sessionId);
            const spot = moved?.key === key ? moved : p;
            return (
              <ThrowableCoin
                key={p.coin.sessionId}
                id={`${coinIdPrefix}-${p.coin.sessionId}`}
                launch={launches.get(p.coin.sessionId)}
                spot={spot}
                home={p}
                contains={(x, y) => layout.contains(p.region, x, y)}
                size={layout}
                face={({ airborne, angle }) =>
                  airborne ? (
                    <CoinFace
                      look={{
                        ...state.look,
                        pose: "standing",
                        tumble: angle
                      }}
                    />
                  ) : (
                    <RestingCoin look={state.look} />
                  )
                }
                tip={
                  <CoinTip
                    client={p.coin.client}
                    title={p.coin.title}
                    ago={agoText(p.coin.latestAt, now)}
                  />
                }
                label={coinLabel(p.coin, magnets, now)}
                dim={state.dim}
                selected={selectedCoin?.sessionId === p.coin.sessionId}
                preview={p.preview}
                onSelect={() =>
                  select({ kind: "coin", sessionId: p.coin.sessionId })
                }
                onRest={(x, y) =>
                  setRested((current) =>
                    new Map(current).set(p.coin.sessionId, { x, y, key })
                  )
                }
                onAway={(away) => setCalling(away ? p.region : null)}
              />
            );
          })}
        </section>
      </div>

      <div aria-live="polite">
        {selectedRow ? (
          <ul className="v1-project-coin-preview">
            {renderConversationPreview(selectedRow)}
          </ul>
        ) : selectedRoll ? (
          <RollDetails
            roll={selectedRoll}
            onUnroll={() => unroll(selectedRoll)}
          />
        ) : (
          (selectedCoin ||
            selectedMagnet ||
            kinSelected ||
            !stage.clusters.length) && (
            <Card className="v1-project-inspector">
              {selectedCoin ? (
                <PanelHead
                  eyebrow="Conversation"
                  title={selectedCoin.title}
                  description="Conversation details unavailable"
                />
              ) : selectedMagnet ? (
                <AnchorDetails
                  magnet={selectedMagnet}
                  colour={anchorColour(selectedMagnet)}
                  stage={stage}
                  magnets={magnets}
                  preview={preview}
                  now={now}
                  projectName={project.name}
                  onPreview={() => setPreview((value) => !value)}
                  onOpen={onOpenConversation}
                />
              ) : kinSelected ? (
                <DirectDetails
                  projectName={project.name}
                  magnets={magnets}
                  direct={direct}
                  unplaced={stage.unsorted}
                  alsoAnchored={coins.filter(
                    (c) => c.kept && c.magnets.length > 0
                  )}
                  now={now}
                  onOpen={onOpenConversation}
                />
              ) : (
                <Overview onProjectSettings={onProjectSettings} />
              )}
            </Card>
          )
        )}
        {(originalRollId || openChest) && (
          <div className="v1-project-roll-up">
            {openChest && (
              <Button
                size="sm"
                variant="outline"
                aria-disabled={gathering}
                onClick={() => toggleChest(null)}
              >
                Close chest
              </Button>
            )}
            {originalRollId && (
              <Button
                size="sm"
                variant="outline"
                aria-disabled={gathering}
                onClick={(event) =>
                  void rollUp(originalRollId, event.currentTarget)
                }
              >
                <Layers aria-hidden="true" /> Roll up
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** An area of floor lit in its Anchor's colour, or the Kin's. */
function Glow({
  area,
  colour,
  selected,
  dim,
  off = false,
  calling = false
}: {
  area: { cx: number; cy: number; rx: number; ry: number };
  colour: string;
  selected: boolean;
  dim: boolean;
  off?: boolean;
  /** A coin of this area is held or in the air: it calls the coin back. */
  calling?: boolean;
}) {
  return (
    <span
      className="v1-project-glow"
      data-selected={selected ? "" : undefined}
      data-dim={dim && !off ? "" : undefined}
      data-off={off ? "" : undefined}
      data-calling={calling ? "" : undefined}
      style={
        {
          left: area.cx - area.rx,
          top: area.cy - area.ry,
          width: area.rx * 2,
          height: area.ry * 2,
          "--glow": colour
        } as CSSProperties
      }
      aria-hidden="true"
    />
  );
}

/** The label at the front of an area: what it is and what it holds. */
function AreaLabel({
  at,
  colour,
  icon,
  name,
  mono = false,
  detail,
  selected,
  label,
  onSelect
}: {
  at: { x: number; y: number; width?: number };
  colour: string;
  icon?: ReactNode;
  name: string;
  mono?: boolean;
  detail: string;
  selected: boolean;
  label: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className="v1-project-area-label"
      style={
        {
          left: at.x,
          top: at.y,
          width: at.width,
          "--glow": colour
        } as CSSProperties
      }
      aria-pressed={selected}
      aria-label={label}
      onClick={onSelect}
    >
      <span className="v1-project-area-name" data-mono={mono ? "" : undefined}>
        {icon ?? <i aria-hidden="true" />}
        <span>{name}</span>
      </span>
      <span className="v1-project-area-detail">{detail}</span>
    </button>
  );
}

function coinLabel(
  coin: StageCoin,
  magnets: Map<string, StageMagnet>,
  now: number
) {
  const via = coin.magnets
    .map((id) => magnets.get(id))
    .filter((m): m is StageMagnet => !!m)
    .map(shortLabel);
  const ago = agoText(coin.latestAt, now);
  return [
    coin.title,
    ago && `active ${ago}`,
    via.length > 0 && `through ${via.join(" and ")}`,
    coin.kept && "added directly"
  ]
    .filter(Boolean)
    .join(", ");
}

function PanelHead({
  eyebrow,
  title,
  description,
  aside
}: {
  eyebrow: string;
  title: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <CardHeader className="v1-project-card-head">
      <div>
        <span className="v1-project-eyebrow">{eyebrow}</span>
        <CardTitle className="v1-project-card-title">{title}</CardTitle>
        {description && (
          <CardDescription className="v1-project-card-description">
            {description}
          </CardDescription>
        )}
      </div>
      {aside}
    </CardHeader>
  );
}

/** A coloured dot and a label: an Anchor, or Added directly. */
function Chip({ colour, children }: { colour: string; children: ReactNode }) {
  return (
    <Badge variant="outline" className="v1-project-chip">
      <i style={{ background: colour }} aria-hidden="true" />
      {children}
    </Badge>
  );
}

function ConversationList({
  coins,
  magnets,
  now,
  onOpen,
  limit = 12
}: {
  coins: readonly StageCoin[];
  magnets: Map<string, StageMagnet>;
  now: number;
  onOpen: (sessionId: string) => void;
  limit?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? coins : coins.slice(0, limit);
  if (coins.length === 0) return null;
  return (
    <>
      <ul className="v1-project-list">
        {shown.map((coin) => (
          <li key={coin.sessionId}>
            <button type="button" onClick={() => onOpen(coin.sessionId)}>
              <span className="v1-project-list-title">{coin.title}</span>
              <span className="v1-project-chips">
                {coin.magnets.map((id) => {
                  const m = magnets.get(id);
                  return m ? (
                    <Chip key={id} colour={anchorColour(m)}>
                      {shortLabel(m)}
                    </Chip>
                  ) : null;
                })}
                {coin.kept && <Chip colour={KIN_COLOUR}>Added directly</Chip>}
              </span>
              <time className="v1-project-list-meta" dateTime={coin.latestAt}>
                {conversationActivity(coin.latestAt, now)}
              </time>
            </button>
          </li>
        ))}
      </ul>
      {coins.length > limit && (
        <button
          type="button"
          className="v1-project-more"
          onClick={() => setAll((value) => !value)}
        >
          {all ? "Show fewer" : `Show all ${coins.length}`}
        </button>
      )}
    </>
  );
}

function Overview({
  onProjectSettings
}: {
  onProjectSettings?: ((opener: HTMLElement) => void) | undefined;
}) {
  return (
    <CardContent className="v1-project-card-body">
      <p className="v1-project-note">
        No Anchors yet. Add a Git Anchor or Folder to bring in its Conversations
        automatically.{" "}
        {onProjectSettings && (
          <button
            type="button"
            className="v1-project-link"
            onClick={(event) => onProjectSettings(event.currentTarget)}
          >
            Open Project settings
          </button>
        )}
      </p>
    </CardContent>
  );
}

function AnchorDetails({
  magnet,
  colour,
  stage,
  magnets,
  preview,
  now,
  projectName,
  onPreview,
  onOpen
}: {
  magnet: StageMagnet;
  colour: string;
  stage: ReturnType<typeof buildProjectStage>;
  magnets: Map<string, StageMagnet>;
  preview: boolean;
  now: number;
  projectName: string;
  onPreview: () => void;
  onOpen: (sessionId: string) => void;
}) {
  const reached = reachedBy(stage, magnet.id);
  const cluster = stage.clusters.find((c) => c.magnet.id === magnet.id)!;
  const rolled = cluster.rolls.reduce((n, roll) => n + roll.coins.length, 0);
  const outcome = removalOutcome(stage, magnet.id);
  const direct = reached.filter((c) => c.kept).length;
  // Other Anchors reaching the same Conversations: where the areas overlap.
  const shared = new Map<string, number>();
  for (const coin of reached)
    for (const id of coin.magnets)
      if (id !== magnet.id) shared.set(id, (shared.get(id) ?? 0) + 1);
  const moves = new Map<string, number>();
  for (const { to } of outcome.snap) moves.set(to, (moves.get(to) ?? 0) + 1);
  return (
    <>
      <PanelHead
        eyebrow={kindLabel(magnet)}
        title={<code>{magnet.label}</code>}
        description={plural(reached.length, "Conversation")}
        aside={
          <div className="v1-project-actions">
            <Button
              size="sm"
              variant="secondary"
              aria-pressed={preview}
              onClick={onPreview}
            >
              <Power aria-hidden="true" />
              {preview ? "End preview" : "Preview removal"}
            </Button>
          </div>
        }
      />
      <CardContent className="v1-project-card-body">
        <ul className="v1-project-facts">
          {rolled > 0 && (
            <li>
              <i style={{ background: colour }} />
              {rolled} older ones packed at the back
            </li>
          )}
          {[...shared].map(([id, n]) => (
            <li key={id}>
              <i style={{ background: anchorColour(magnets.get(id)!) }} />
              <span>
                {n} also through <code>{shortLabel(magnets.get(id)!)}</code>
              </span>
            </li>
          ))}
          {direct > 0 && (
            <li>
              <i style={{ background: KIN_COLOUR }} />
              {direct} also added directly
            </li>
          )}
        </ul>
        {preview && (
          <div className="v1-project-preview" role="status">
            <b>If you remove this Anchor:</b>
            {[...moves].map(([to, n]) => (
              <span key={to}>
                {plural(n, "Conversation")} {n === 1 ? "stays" : "stay"} through{" "}
                <code>{shortLabel(magnets.get(to)!)}</code>
              </span>
            ))}
            {outcome.pouch.length > 0 && (
              <span>
                {plural(outcome.pouch.length, "Conversation")} added directly
                {outcome.pouch.length === 1 ? "moves" : "move"} under the Kin
              </span>
            )}
            <span>
              {outcome.leave.length === 0
                ? `No Conversation leaves ${projectName}`
                : `${plural(outcome.leave.length, "Conversation")} ${outcome.leave.length === 1 ? "leaves" : "leave"} ${projectName}`}
            </span>
          </div>
        )}
        <ConversationList
          coins={reached}
          magnets={magnets}
          now={now}
          onOpen={onOpen}
        />
      </CardContent>
    </>
  );
}

function DirectDetails({
  projectName,
  magnets,
  direct,
  unplaced,
  alsoAnchored,
  now,
  onOpen
}: {
  projectName: string;
  magnets: Map<string, StageMagnet>;
  direct: readonly StageCoin[];
  unplaced: readonly StageCoin[];
  alsoAnchored: readonly StageCoin[];
  now: number;
  onOpen: (sessionId: string) => void;
}) {
  return (
    <>
      <PanelHead
        eyebrow="Added directly"
        title={`Under ${projectName}'s Kin`}
        description={
          direct.length === 0
            ? "Nothing added directly without an Anchor."
            : plural(
                direct.length,
                "Conversation added directly",
                "Conversations added directly"
              )
        }
      />
      <CardContent className="v1-project-card-body">
        <ConversationList
          coins={direct}
          magnets={magnets}
          now={now}
          onOpen={onOpen}
        />
        {alsoAnchored.length > 0 && (
          <>
            <p className="v1-project-note">
              {plural(alsoAnchored.length, "more Conversation")} added directly
              lie in their Anchor's area
            </p>
            <ConversationList
              coins={alsoAnchored}
              magnets={magnets}
              now={now}
              onOpen={onOpen}
            />
          </>
        )}
        {unplaced.length > 0 && (
          <>
            <p className="v1-project-note">Membership details unavailable</p>
            <ConversationList
              coins={unplaced}
              magnets={magnets}
              now={now}
              onOpen={onOpen}
            />
          </>
        )}
      </CardContent>
    </>
  );
}
