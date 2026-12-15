import {
  clusterCoins,
  type CoinRoll,
  type ProjectStage,
  type StageCoin
} from "./project-stage-model.js";

/**
 * Where everything lies on a Project page's floor. Each Anchor lights an
 * area of floor, and its Conversations' coins lie scattered over it. Two
 * Anchors that reach the same Conversations overlap, and those coins lie
 * where both glow. Conversations added directly lie in the Kin's own area,
 * under it.
 *
 * Pure geometry in stage pixels; the page draws it.
 */

export type Ellipse = { cx: number; cy: number; rx: number; ry: number };
export type FloorArea = Ellipse & { magnetId: string; row: number };
/** A coin's place: an Anchor's area, the overlap of two, or the Kin's. */
export type FloorRegion =
  | { kind: "area"; id: string }
  | { kind: "both"; ids: [string, string] }
  | { kind: "kin" };
export type FloorCoin = {
  coin: StageCoin;
  x: number;
  y: number;
  region: FloorRegion;
  /** With a removal previewed: it moves to another area, to the Kin's, or
   * leaves the Project. */
  preview?: "snap" | "kin" | "leave";
};
export type FloorRoll = {
  id: string;
  magnetId: string | null;
  kind: CoinRoll["kind"];
  coins: readonly StageCoin[];
  x: number;
  y: number;
};
export type FloorLayout = {
  width: number;
  height: number;
  /** Where the Kin's feet are, centred. */
  kin: { x: number; y: number; size: number };
  kinArea: Ellipse;
  areas: Map<string, FloorArea>;
  /** Each label's top centre, under its area. */
  labels: Map<string, { x: number; y: number; width: number }>;
  kinLabel: { x: number; y: number };
  coins: FloorCoin[];
  rolls: FloorRoll[];
  /** Whether a point lies where coins of `region` may rest. */
  contains: (region: FloorRegion, x: number, y: number) => boolean;
  /** Whether a roll may rest in its Anchor area or in the Kin roll strip. */
  containsRoll: (magnetId: string | null, x: number, y: number) => boolean;
};

export const KIN_SIZE = 104;
const KIN_TOP = 14;
/** How flat an area lies on the floor: its depth over its width. */
const FLATTEN = 0.3;
/** Room a lying coin needs, and how densely coins fill an area. */
const COIN_W = 24;
const COIN_H = 14;
const FILL = 0.4;
const MIN_RX = 76;
const MAX_RX = 330;
const SIDE = 28;
const GAP = 36;
/**
 * Room under each area for its two-line label, with clearance for the coins
 * of the row behind, whose faces stand up above their spots.
 */
const LABEL_ROOM = 80;
const MIN_HEIGHT = 300;
/** A roll takes about as much floor as this many loose coins. */
const ROLL_LOAD = 3;
// Allow for the larger chest hit target only in areas containing one.
function rollGrid(rolls: readonly CoinRoll[]) {
  const chests = rolls.some((roll) => roll.kind === "chest");
  const step = chests ? 42 : 34;
  const rowHeight = chests ? 32 : 26;
  return { step, rowHeight, across: 1, count: rolls.length };
}
const LABEL_GAP = 10;
const LABEL_GUTTER = 12;

function labelsInRow(
  row: FloorArea[],
  width: number,
  desiredWidth: (id: string) => number
) {
  const available = width - 2 * LABEL_GUTTER - (row.length - 1) * LABEL_GAP;
  const widths = row.map(({ magnetId }) =>
    Math.min(desiredWidth(magnetId), available / row.length)
  );
  let start = LABEL_GUTTER;
  let remaining =
    widths.reduce((sum, size) => sum + size, 0) + (row.length - 1) * LABEL_GAP;
  return row.map((area, index) => {
    const size = widths[index]!;
    const left = Math.max(
      start,
      Math.min(area.cx - size / 2, width - LABEL_GUTTER - remaining)
    );
    start = left + size + LABEL_GAP;
    remaining -= size + LABEL_GAP;
    return { x: left + size / 2, y: area.cy + area.ry + 8, width: size };
  });
}

export const regionKey = (region: FloorRegion) =>
  region.kind === "area"
    ? `area:${region.id}`
    : region.kind === "both"
      ? `both:${region.ids.join("|")}`
      : "kin";
const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** A small seeded random, so a coin lies in the same place every render. */
function seeded(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const insideEllipse = (x: number, y: number, e: Ellipse, margin = 1) =>
  ((x - e.cx) / (e.rx * margin)) ** 2 + ((y - e.cy) / (e.ry * margin)) ** 2 <=
  1;

/** The half-width an area needs to hold `load` coins. */
const radiusFor = (load: number) =>
  Math.max(
    MIN_RX,
    Math.min(
      MAX_RX,
      Math.sqrt(
        (Math.max(load, 1) * COIN_W * COIN_H) / (Math.PI * FLATTEN * FILL)
      )
    )
  );

/** Anchors in an order that keeps those sharing Conversations side by side,
 * the busiest first. */
function chain(
  ids: readonly string[],
  load: Map<string, number>,
  shares: Map<string, number>
) {
  const left = [...ids].sort((a, b) => load.get(b)! - load.get(a)!);
  const order = left.length ? [left.shift()!] : [];
  while (left.length) {
    const end = order.at(-1)!;
    const start = order[0]!;
    let best = -1;
    let atStart = false;
    let most = 0;
    left.forEach((id, index) => {
      const toEnd = shares.get(pairKey(end, id)) ?? 0;
      const toStart = shares.get(pairKey(start, id)) ?? 0;
      if (toEnd > most) [most, best, atStart] = [toEnd, index, false];
      if (toStart > most) [most, best, atStart] = [toStart, index, true];
    });
    if (best < 0) order.push(left.shift()!);
    else if (atStart) order.unshift(left.splice(best, 1)[0]!);
    else order.push(left.splice(best, 1)[0]!);
  }
  return order;
}

export function layoutFloor(
  stage: ProjectStage,
  width: number,
  {
    preview = null,
    labelWidth = () => 160
  }: {
    preview?: string | null;
    /** How wide each Anchor's label is, so neighbours' labels don't collide. */
    labelWidth?: (magnetId: string) => number;
  } = {}
): FloorLayout {
  const loose = stage.clusters.flatMap((cluster) => cluster.coins);
  const direct = stage.kinPile.coins;
  const ids = stage.clusters.map((cluster) => cluster.magnet.id);

  // Every pair of Anchors that reach the same Conversations.
  const shares = new Map<string, number>();
  for (const coin of stage.clusters.flatMap(clusterCoins))
    for (let i = 0; i < coin.magnets.length; i++)
      for (let j = i + 1; j < coin.magnets.length; j++) {
        const key = pairKey(coin.magnets[i]!, coin.magnets[j]!);
        shares.set(key, (shares.get(key) ?? 0) + 1);
      }

  // How much each area holds: its own loose coins, half of each shared one,
  // and its rolls.
  const grids = new Map(
    stage.clusters.map(({ magnet, rolls }) => [magnet.id, rollGrid(rolls)])
  );
  const load = new Map(ids.map((id) => [id, 0]));
  for (const coin of loose) {
    const [first, second] = coin.magnets;
    if (second) {
      load.set(first!, load.get(first!)! + 0.5);
      load.set(second, load.get(second)! + 0.5);
    } else load.set(first!, load.get(first!)! + 1);
  }
  for (const cluster of stage.clusters)
    load.set(
      cluster.magnet.id,
      load.get(cluster.magnet.id)! + cluster.rolls.length * ROLL_LOAD
    );

  // The Kin's area, at the back, holds what was added directly.
  const kinRx = Math.min(
    Math.max(120, radiusFor(direct.length + 6)),
    width / 2 - SIDE
  );
  const kinArea: Ellipse = {
    cx: width / 2,
    cy: KIN_TOP + KIN_SIZE - 4,
    rx: kinRx,
    ry: Math.max(28, kinRx * FLATTEN * 0.85)
  };
  const kin = {
    x: width / 2,
    y: kinArea.cy + 4,
    size: KIN_SIZE
  };
  const kinLabel = { x: kinArea.cx, y: kinArea.cy + kinArea.ry + 8 };
  const kinStep = rollGrid(stage.kinPile.rolls).step;
  const kinRollAcross = Math.max(1, Math.floor((width - 2 * SIDE) / kinStep));
  const kinRollRows = Math.ceil(stage.kinPile.rolls.length / kinRollAcross);
  const kinRolls: FloorRoll[] = stage.kinPile.rolls.map((roll, index) => {
    const rowStart = Math.floor(index / kinRollAcross) * kinRollAcross;
    const rowSize = Math.min(
      kinRollAcross,
      stage.kinPile.rolls.length - rowStart
    );
    return {
      id: `kin-roll:${roll.id}`,
      magnetId: null,
      kind: roll.kind,
      coins: roll.coins,
      x: kin.x + (index - rowStart - (rowSize - 1) / 2) * kinStep,
      y: kinLabel.y + LABEL_ROOM + Math.floor(index / kinRollAcross) * kinStep
    };
  });

  // Anchors in rows, front row first; neighbours that share overlap.
  const order = chain(ids, load, shares);
  const perRow = width < 900 ? 3 : 4;
  const rows: string[][] = [];
  for (let i = 0; i < order.length; i += perRow)
    rows.push(order.slice(i, i + perRow));
  const overlaps = new Set<string>();
  const placedRows = rows.map((row, rowIndex) => {
    const radii = row.map((id) => radiusFor(load.get(id)!));
    // Positive: how far two neighbours overlap; negative: the gap between.
    const joins = row.slice(1).map((id, i) => {
      const shared = shares.get(pairKey(row[i]!, id)) ?? 0;
      if (!shared) return -GAP;
      const smaller = Math.min(radii[i]!, radii[i + 1]!);
      // Wide enough that the overlap holds the shared coins it shows.
      const shown = Math.min(shared, 24);
      const need =
        (2 * shown * COIN_W * COIN_H) /
        (FILL * Math.PI * smaller * FLATTEN * 0.9);
      return Math.max(40, Math.min(need, 1.1 * smaller));
    });
    const total =
      radii.reduce((sum, rx) => sum + 2 * rx, 0) -
      joins.reduce((sum, join) => sum + join, 0);
    const scale = Math.min(1, (width - 2 * SIDE) / total);
    let x = (width - total * scale) / 2;
    return row.map((id, i): FloorArea => {
      const rx = radii[i]! * scale;
      if (i > 0) {
        x -= joins[i - 1]! * scale;
        if (joins[i - 1]! > 0) overlaps.add(pairKey(row[i - 1]!, id));
      }
      const grid = grids.get(id)!;
      // Keep each centred grid on its side of the midpoint between
      // neighbouring Anchor centres. Reserve the full button width even
      // for partial rows, and wrap excess rolls before measuring the row.
      const left = radii[i - 1];
      const right = radii[i + 1];
      const span = Math.min(
        1.2 * rx,
        left ? rx + (left - joins[i - 1]!) * scale : Infinity,
        right ? rx + (right - joins[i]!) * scale : Infinity
      );
      grid.across = Math.max(1, Math.floor(span / grid.step));
      const rollRows = Math.ceil(grid.count / grid.across);
      const area = {
        magnetId: id,
        row: rowIndex,
        cx: x + rx,
        cy: 0,
        rx,
        ry: Math.max(rx * FLATTEN, rollRows * grid.rowHeight)
      };
      x += 2 * rx;
      return area;
    });
  });

  // Back rows first, under the Kin's label.
  const areas = new Map<string, FloorArea>();
  const labels: FloorLayout["labels"] = new Map();
  let cursor = kinLabel.y + LABEL_ROOM + kinRollRows * kinStep;
  for (const row of [...placedRows].reverse()) {
    const deepest = Math.max(...row.map((area) => area.ry));
    const cy = cursor + deepest;
    // Labels sit under their areas, nudged apart where areas overlap.
    for (const area of row) {
      area.cy = cy;
      areas.set(area.magnetId, area);
    }
    labelsInRow(row, width, labelWidth).forEach((label, index) =>
      labels.set(row[index]!.magnetId, label)
    );
    cursor = cy + deepest + LABEL_ROOM;
  }
  const height = Math.max(MIN_HEIGHT, Math.round(cursor));

  // Fill centred rows from the back, keeping a clear gap between hit targets.
  const rolls: FloorRoll[] = [...kinRolls];
  for (const cluster of stage.clusters) {
    const area = areas.get(cluster.magnet.id)!;
    const grid = grids.get(cluster.magnet.id)!;
    const across = grid.across;
    cluster.rolls.forEach((roll, index) => {
      const row = Math.floor(index / across);
      const columns = Math.min(across, cluster.rolls.length - row * across);
      rolls.push({
        id: `roll:${cluster.magnet.id}:${roll.id}`,
        magnetId: cluster.magnet.id,
        kind: roll.kind,
        coins: roll.coins,
        x: Math.round(
          area.cx + ((index % across) - (columns - 1) / 2) * grid.step
        ),
        y: Math.round(area.cy - area.ry * 0.5 + row * grid.rowHeight)
      });
    });
  }

  const regionFor = (
    coin: StageCoin,
    without: string | null
  ): FloorRegion | null => {
    const live = coin.magnets.filter((id) => id !== without);
    const [first, second] = live;
    if (first && second && overlaps.has(pairKey(first, second)))
      return {
        kind: "both",
        ids: (first < second ? [first, second] : [second, first]) as [
          string,
          string
        ]
      };
    if (first) return { kind: "area", id: first };
    if (coin.kept || coin.magnets.length === 0) return { kind: "kin" };
    return null;
  };
  const neighbours = (id: string) =>
    [...overlaps]
      .map((key) => key.split("|"))
      .filter((pair) => pair.includes(id))
      .map((pair) => areas.get(pair.find((other) => other !== id)!)!);
  const accepts = (region: FloorRegion) => {
    if (region.kind === "kin")
      return (x: number, y: number) =>
        insideEllipse(x, y, kinArea, 0.84) &&
        (Math.abs(x - kin.x) > KIN_SIZE * 0.42 || y > kin.y + 10);
    if (region.kind === "both") {
      const [a, b] = region.ids.map((id) => areas.get(id)!);
      return (x: number, y: number) =>
        insideEllipse(x, y, a!, 0.9) && insideEllipse(x, y, b!, 0.9);
    }
    const area = areas.get(region.id)!;
    const others = neighbours(region.id);
    const own = rolls.filter((roll) => roll.magnetId === region.id);
    return (x: number, y: number) =>
      insideEllipse(x, y, area, 0.86) &&
      others.every((other) => !insideEllipse(x, y, other, 1.04)) &&
      own.every((roll) => {
        const extra = roll.kind === "chest" ? 4 : 0;
        return (
          Math.abs(roll.x - x) > 26 + extra || Math.abs(roll.y - y) > 14 + extra
        );
      });
  };
  const bounds = (region: FloorRegion): Ellipse => {
    if (region.kind === "kin") return kinArea;
    if (region.kind === "area") return areas.get(region.id)!;
    const [a, b] = region.ids.map((id) => areas.get(id)!) as [
      FloorArea,
      FloorArea
    ];
    const left = Math.max(a.cx - a.rx, b.cx - b.rx);
    const right = Math.min(a.cx + a.rx, b.cx + b.rx);
    return {
      cx: (left + right) / 2,
      cy: a.cy,
      rx: Math.max(10, (right - left) / 2),
      ry: Math.min(a.ry, b.ry)
    };
  };

  // Coins already in a place keep their spots; one arriving in a preview
  // finds a spot among them.
  const taken = new Map<string, { x: number; y: number }[]>();
  const place = (coin: StageCoin, region: FloorRegion) => {
    const key = regionKey(region);
    const here = taken.get(key) ?? [];
    taken.set(key, here);
    const fits = accepts(region);
    const box = bounds(region);
    const random = seeded(`${coin.sessionId}:${key}`);
    let best = { x: box.cx, y: box.cy, room: -1 };
    for (let attempt = 0; attempt < 60; attempt++) {
      const x = box.cx + (random() * 2 - 1) * box.rx;
      const y = box.cy + (random() * 2 - 1) * box.ry;
      if (!fits(x, y)) continue;
      const room = Math.min(
        8,
        ...here.map((p) => Math.hypot((p.x - x) / COIN_W, (p.y - y) / COIN_H))
      );
      if (room > best.room) best = { x, y, room };
      if (room >= 1) break;
    }
    const spot = { x: Math.round(best.x), y: Math.round(best.y) };
    here.push(spot);
    return spot;
  };

  const all = [...loose, ...direct];
  const base = new Map(
    all.map((coin) => {
      const region = regionFor(coin, null) ?? { kind: "kin" as const };
      return [coin.sessionId, { ...place(coin, region), region }];
    })
  );
  const coins = all.map((coin): FloorCoin => {
    const at = base.get(coin.sessionId)!;
    if (!preview || !coin.magnets.includes(preview)) return { coin, ...at };
    const region = regionFor(coin, preview);
    if (!region) return { coin, ...at, preview: "leave" };
    if (regionKey(region) === regionKey(at.region)) return { coin, ...at };
    return {
      coin,
      ...place(coin, region),
      region,
      preview: region.kind === "kin" ? "kin" : "snap"
    };
  });

  return {
    width,
    height,
    kin,
    kinArea,
    areas,
    labels,
    kinLabel,
    coins,
    rolls,
    contains: (region, x, y) => accepts(region)(x, y),
    containsRoll: (id, x, y) => {
      if (id === null) {
        const start = kinLabel.y + LABEL_ROOM;
        return (
          x >= SIDE &&
          x <= width - SIDE &&
          y >= start - kinStep / 2 &&
          y < start + (kinRollRows - 0.5) * kinStep
        );
      }
      const area = areas.get(id);
      return (
        !!area &&
        insideEllipse(x, y, area, 0.86) &&
        neighbours(id).every((other) => !insideEllipse(x, y, other, 1.04))
      );
    }
  };
}
