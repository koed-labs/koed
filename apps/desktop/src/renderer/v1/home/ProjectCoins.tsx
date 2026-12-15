import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties
} from "react";
import { CoinFace, CoinTip, RestingCoin } from "../coin/ConversationCoin.js";
import { ThrowableCoin } from "../project-page/ThrowableCoin.js";
import "../project-page/anchor-map.css";
import { formatHomeAgo, type HomeProjectEntry } from "./home-model.js";
import { hashUnit } from "./home-floor-layout.js";
import { projectCollection, type ProjectCoin } from "./project-collections.js";
import { insideField, scatter, type Field } from "./project-coin-layout.js";
import type { StageBox, StagePlacement } from "./stage-layout.js";
import type { useHomeFloor } from "./use-home-floor.js";
import "./project-coins.css";

type Floor = ReturnType<typeof useHomeFloor>["floor"];
type Pile = ReturnType<typeof projectCollection>;
const empty: ProjectCoin[] = [];

// A bounded silhouette, behind the Kin. Keep the real packing thresholds
// even when there isn't room to draw every stack.
function BackPile({
  seed,
  pile,
  limit,
  field,
  depth
}: {
  seed: string;
  pile: Pile;
  limit: number;
  field: Field;
  depth: number;
}) {
  const extra = pile.coins.length - limit;
  const stacks = Math.min(9, Math.ceil(Math.max(0, extra) / 4));
  const packs = [...pile.rolls]
    .sort((a, b) => Number(b.kind === "chest") - Number(a.kind === "chest"))
    .slice(0, 5);
  const count = stacks + packs.length;
  if (!count) return null;
  const span = Math.min(field.rx * 2.25, (count - 1) * 29);
  const places = Array.from(
    { length: count },
    (_, i) => -span / 2 + (i / Math.max(1, count - 1)) * span
  );
  // Mix packs and loose stacks across the full width, with some occluded.
  const order = places
    .map((_, i) => i)
    .sort((a, b) => hashUnit(seed, a) - hashUnit(seed, b));
  // Keep the chest legible, even when the Kin hides the middle of the pile.
  const chest = packs.findIndex((pack) => pack.kind === "chest");
  if (chest >= 0) {
    const edge = order.indexOf(count - 1);
    [order[chest], order[edge]] = [order[edge]!, order[chest]!];
  }
  const heights = Array.from({ length: stacks }, () => 0);
  for (let i = 0; i < Math.min(extra, stacks * 6); i++) {
    const index =
      i < stacks ? i : Math.floor(hashUnit(seed + ":height", i) * stacks);
    heights[index] = heights[index]! + 1;
  }
  return (
    <div
      aria-hidden="true"
      className="v1-home-back-pile"
      style={{ left: field.x, top: field.y - depth }}
    >
      {order.map((slot, i) => {
        const pack = packs[i];
        const row = pile.coins[limit + i - packs.length];
        const height = pack ? 1 : Math.min(8, heights[i - packs.length]!);
        const y =
          pack?.kind === "chest"
            ? 5
            : hashUnit(seed + ":depth", slot) * 30 - 15;
        return (
          <span
            key={slot}
            style={{
              left: places[slot]! + hashUnit(seed + ":stack", slot) * 14 - 7,
              top: y,
              zIndex: pack?.kind === "chest" ? 35 : Math.round(y) + 16
            }}
          >
            {Array.from({ length: height }, (_, k) => (
              <i
                key={k}
                style={{
                  top: -3.4 * k,
                  left: hashUnit("tilt", slot * 8 + k) * 3 - 1.5
                }}
              >
                <CoinFace
                  look={
                    pack
                      ? {
                          client: null,
                          turns: 24,
                          count: pack.coins.length,
                          age: "aged"
                        }
                      : {
                          turns: 20,
                          client: row?.client ?? null,
                          age: row?.age ?? "current"
                        }
                  }
                />
              </i>
            ))}
          </span>
        );
      })}
    </div>
  );
}

function CoinField({
  pile,
  field,
  limit,
  depth,
  size,
  floor,
  id,
  colour,
  now
}: {
  pile: Pile;
  field: Field;
  limit: number;
  depth: number;
  size: StageBox;
  floor: Floor;
  id: string;
  colour: string;
  now: number;
}) {
  const previous = useRef(new Map<string, { x: number; y: number }>());
  const [moved, setMoved] = useState(0);
  const [away, setAway] = useState(false);
  const coins = pile.coins.slice(0, limit);
  const spots = useMemo(
    () =>
      scatter(
        pile.coins.slice(0, limit).map((c) => c.key),
        field,
        previous.current
      ),
    [pile.coins, limit, field.x, field.y, field.rx, field.ry, moved]
  );
  useLayoutEffect(() => {
    previous.current = spots;
  }, [spots]);
  const match = floor.assigned?.projectIds.includes(id);
  return (
    <div
      className="v1-home-field"
      data-coin-field={id}
      data-linked={match || undefined}
      data-away={away || undefined}
    >
      <div
        className="v1-home-pool"
        aria-hidden="true"
        style={
          {
            left: field.x,
            top: field.y - depth * 0.35,
            width: field.rx * 2 + 90,
            height: depth + 68,
            "--pool": colour
          } as CSSProperties
        }
      />
      <BackPile seed={id} {...{ pile, field, limit, depth }} />
      <div className="v1-home-project-floor">
        {coins.map((c) => {
          const spot = spots.get(c.key)!;
          const look = { client: c.client, age: c.age, turns: c.turns };
          const selected = floor.assigned?.key === c.key;
          const client =
            floor.selection?.kind === "client" ? floor.selection.key : null;
          return (
            <ThrowableCoin
              key={c.key}
              conversationKey={c.key}
              className="v1-project-coin v1-home-project-coin"
              spot={spot}
              home={spot}
              contains={(x, y) => insideField(field, x, y)}
              size={size}
              face={({ airborne, angle }) =>
                airborne ? (
                  <CoinFace
                    look={{ ...look, pose: "standing", tumble: angle }}
                  />
                ) : (
                  <RestingCoin look={look} />
                )
              }
              tip={
                <span
                  style={
                    {
                      "--coin-offset": spot.x - size.width / 2 + "px"
                    } as CSSProperties
                  }
                >
                  <CoinTip
                    client={c.client}
                    title={c.title}
                    ago={formatHomeAgo(c.latestAt, now)}
                  />
                </span>
              }
              label={c.title}
              selected={selected}
              dim={client !== null && client !== c.client}
              onSelect={() => floor.select("coin", c.key, id)}
              onOpen={() => floor.onOpen?.(c.key, id)}
              onRest={(x, y) => {
                previous.current.set(c.key, { x, y });
                setMoved((n) => n + 1);
              }}
              onAway={setAway}
            />
          );
        })}
      </div>
    </div>
  );
}

export function ProjectCoins({
  entry,
  at,
  front,
  size,
  floor,
  now,
  colour
}: {
  entry: HomeProjectEntry;
  at: StagePlacement;
  front: boolean;
  size: StageBox;
  floor: Floor;
  now: number;
  colour: string;
}) {
  const { id } = entry;
  const members = floor.projects.get(id) ?? empty;
  const project = floor.inventory?.find((p) => p.id === id);
  const pile = useMemo(
    () => projectCollection(members, project),
    [members, project]
  );
  const width = size.width;
  const compact = width < 620;
  const field = {
    x: width / 2 + at.x,
    y: size.height - at.bottom - (front ? 68 : 40),
    rx: Math.min(front ? 76 : 52, width * (front ? 0.123 : 0.094)),
    ry: front ? 17 : 12
  };
  const limit = front ? (compact ? 5 : 7) : 3;
  return (
    <CoinField
      {...{ pile, field, limit, size, floor, id, colour, now }}
      depth={front ? 53 : 34}
    />
  );
}
