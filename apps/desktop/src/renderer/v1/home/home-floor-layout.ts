import { AGED_AFTER_DAYS } from "../coin/coin-age.js";
import { ROLL_SIZE, type CoinGroup } from "../coin/coin-groups.js";

// Loose coins rest in a shallow band above the caption: a lane is how far up
// the band (towards the back) a coin lies. The band is kept clear of the Kin's
// label above it and the heading below it.
export const COIN_LANE_DEPTH = 26;
export const COIN_BAND = 56;
// Slide a loose 12px scatter through the front band as activity gets older.
// Pixel steps keep resting coins still between meaningful changes in age.
const FRONT_SCATTER = 12;
export function frontOffset(latestAt: string, now: number) {
  const elapsed = now - Date.parse(latestAt);
  const age = Number.isFinite(elapsed)
    ? Math.min(1, Math.max(0, elapsed / (AGED_AFTER_DAYS * 86_400_000)))
    : 0.5;
  return Math.round(age * (COIN_LANE_DEPTH - FRONT_SCATTER));
}

const COIN_SPACING_X = 14;
const COIN_SPACING_LANE = 7;
type GroupKind = CoinGroup<unknown>["kind"];
export type CoinSpot = {
  x: number;
  lane: number;
  frontOffset?: number | undefined;
  // The planes overlap, so depth alone cannot identify a coin's plane.
  back?: true;
  group?: GroupKind | undefined;
};
export const hashUnit = (key: string, salt: number) => {
  let hash = 2166136261 ^ salt;
  for (let i = 0; i < key.length; i += 1)
    hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  hash = Math.imul(hash ^ (hash >>> 15), 2246822507);
  return ((hash >>> 0) % 10_000) / 10_000;
};
const clashes = (spot: CoinSpot, others: readonly CoinSpot[]) => {
  for (const other of others) {
    // Keep the denser front scatter, but respect the full footprint of
    // rear items even where the planes overlap.
    const rear = spot.back || other.back;
    // Lanes measure the bottom of the artwork. Only the nearer item's
    // height extends into the space between the two lanes.
    const nearer = spot.lane < other.lane ? spot : other;
    const height = nearer.group === "chest" ? 30 : nearer.group ? 22 : 12;
    const groups = Number(!!spot.group) + Number(!!other.group);
    const chests =
      Number(spot.group === "chest") + Number(other.group === "chest");
    if (
      Math.abs(other.x - spot.x) <
        (rear ? 18 + groups * 8 + chests * 4 : COIN_SPACING_X) &&
      Math.abs(other.lane - spot.lane) < (rear ? height : COIN_SPACING_LANE)
    )
      return true;
  }
  return false;
};
// Try the closest clear spot to either side of a landing, without changing
// its depth. Prefer a small overlap to losing a coin outside a narrow stage.
export function nearestLanding(
  target: CoinSpot,
  half: number,
  others: readonly CoinSpot[]
) {
  if (!clashes(target, others)) return target;
  for (let step = 4; step <= half * 2; step += 4) {
    for (const x of [target.x + step, target.x - step]) {
      if (Math.abs(x) <= half && !clashes({ ...target, x }, others))
        return { ...target, x };
    }
  }
  return target;
}

// A stable pseudo-random spot, trying a few more times to keep clear of the
// coins already placed so they don't pile into one clump.
export const restingSpot = (
  key: string,
  half: number,
  placed: readonly CoinSpot[],
  offset?: number,
  previous?: CoinSpot
) => {
  // Ageing or renewed activity moves a coin in depth. Keep the horizontal
  // landing from its last throw whenever the new lane is clear.
  if (offset !== undefined && previous?.frontOffset !== undefined) {
    const scatter = Math.max(
      0,
      Math.min(FRONT_SCATTER, previous.lane - previous.frontOffset)
    );
    const x = Math.max(-half, Math.min(half, previous.x));
    const moved = nearestLanding(
      { x, lane: offset + scatter, frontOffset: offset },
      half,
      placed
    );
    if (!clashes(moved, placed)) return moved;
  }
  let spot: CoinSpot = { x: 0, lane: 0 };
  const shared = placed.some((other) => other.back);
  const attempts = shared || offset !== undefined ? 32 : 10;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    spot = {
      x: (hashUnit(key, attempt * 2) - 0.5) * 2 * half,
      frontOffset: offset,
      lane:
        (offset ?? 0) +
        hashUnit(key, attempt * 2 + 1) *
          (offset === undefined ? COIN_LANE_DEPTH : FRONT_SCATTER)
    };
    if (!clashes(spot, placed)) return spot;
  }
  if (offset !== undefined) {
    spot = nearestLanding(spot, half, placed);
    if (!clashes(spot, placed)) return spot;
  }
  // Rolls can occupy much of a narrow stage. Try the clear front edge
  // before accepting a crowded spot in the overlap.
  if (shared) {
    const edge = nearestLanding({ ...spot, lane: 0 }, half, placed);
    if (!clashes(edge, placed)) return edge;
  }
  return spot;
};

const insertByX = (byX: CoinSpot[], spot: CoinSpot) => {
  let low = 0;
  let high = byX.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    // Insert after ties to match a stable sort of placement order.
    if (byX[mid]!.x <= spot.x) low = mid + 1;
    else high = mid;
  }
  byX.splice(low, 0, spot);
};

// If the scattered samples all clash, scan from the left at each lane where
// an occupied band ends. A crowded floor may have no open spot left.
const openRestingSpot = (
  half: number,
  placed: readonly CoinSpot[],
  byX: readonly CoinSpot[],
  firstUnchecked: number,
  onScanLane?: (lane: number) => void
) => {
  // Leave room for floating-point rounding at the minimum spacing.
  const gap = 0.000001;
  for (const lane of [
    ...(firstUnchecked === 0 ? [0] : []),
    ...placed
      .slice(firstUnchecked)
      .map((spot) => spot.lane + COIN_SPACING_LANE + gap)
  ]) {
    if (lane > COIN_LANE_DEPTH) continue;
    onScanLane?.(lane);
    let x = -half;
    for (const other of byX) {
      if (Math.abs(other.lane - lane) >= COIN_SPACING_LANE) continue;
      if (x <= other.x - COIN_SPACING_X - gap) break;
      x = Math.max(x, other.x + COIN_SPACING_X + gap);
    }
    if (x <= half) return { x, lane };
  }
  return undefined;
};

export const fitRestingSpots = (
  resting: ReadonlyMap<string, CoinSpot>,
  half?: number,
  onScanLane?: (lane: number) => void
) => {
  const spots = new Map<string, CoinSpot>();
  const placed: CoinSpot[] = [];
  const displaced: [string, CoinSpot][] = [];
  const corrected: { key: string; prior: CoinSpot; spot: CoinSpot }[] = [];
  // Give every in-bounds coin its spot before fitting coins displaced by resize.
  for (const [key, spot] of resting) {
    if (half !== undefined && Math.abs(spot.x) > half) {
      displaced.push([key, spot]);
    } else {
      spots.set(key, spot);
      placed.push(spot);
    }
  }
  let firstUnchecked = 0;
  let byX: CoinSpot[] | undefined;
  if (half !== undefined)
    for (const [key, prior] of displaced) {
      let spot = { ...prior, x: Math.sign(prior.x) * half };
      if (clashes(spot, placed)) {
        spot = restingSpot(key, half, placed, prior.frontOffset);
        if (clashes(spot, placed)) {
          byX ??= [...placed].sort((a, b) => a.x - b.x);
          const openSpot = openRestingSpot(
            half,
            placed,
            byX,
            firstUnchecked,
            onScanLane
          );
          if (openSpot) spot = { ...spot, ...openSpot };
          // Adding coins cannot reopen checked lanes, but can introduce new ones.
          else firstUnchecked = placed.length;
        }
      }
      spots.set(key, spot);
      placed.push(spot);
      if (byX) insertByX(byX, spot);
      corrected.push({ key, prior, spot });
    }
  return { spots, placed, corrected };
};

// Share the last 8px of the front plane. Rolls stay in a shallower band
// than loose coins, including after a throw.
const REAR_START = COIN_LANE_DEPTH - 8;
const ROLL_LANE_DEPTH = 15;
export const rollKey = (id: string) => "group:" + id;
type Floor = {
  conversations: readonly { key: string }[];
  rolls: readonly { id: string; kind: GroupKind }[];
  rear: ReadonlySet<string>;
  released: { coins: readonly unknown[] } | undefined;
};

const groupsAcross = (width = 900) =>
  Math.max(1, Math.floor((width - 64) / 40));
const groupCount = (coins: Floor) =>
  coins.rolls.length + (coins.released ? 1 : 0);

export function coinBand(coins: Floor, width = 900) {
  if (!coins.conversations.length) return 0;
  if (!coins.rear.size) return COIN_BAND;
  // Reserve space for one opened roll so unrolling doesn't lift the Kin.
  const groups = groupCount(coins);
  const loose =
    coins.rear.size - coins.rolls.length - (coins.released?.coins.length ?? 0);
  const across = groupsAcross(width);
  // Four loose coins occupy roughly the footprint of one roll.
  const rows = Math.ceil(
    (groups + (loose + (groups ? ROLL_SIZE : 0)) / 4) / across
  );
  return REAR_START + 32 + Math.max(1, rows) * COIN_LANE_DEPTH;
}

export function placeRear(
  coins: Floor,
  width: number | undefined,
  resting: ReadonlyMap<string, CoinSpot>,
  front: readonly CoinSpot[] = []
) {
  const half = Math.max(0, (width ?? 900) / 2 - 40);
  const coinDepth = coinBand(coins, width) - 32 - REAR_START;
  // Share extra rows on crowded floors, leaving the deepest part for
  // released coins. Opening a roll doesn't change either range.
  const rollDepth = coinDepth - COIN_LANE_DEPTH + ROLL_LANE_DEPTH;
  const spots = new Map<string, CoinSpot>();
  const placed = [...front];
  const groups = new Map(
    coins.rolls.map((roll) => [rollKey(roll.id), roll.kind])
  );
  const reserve = (key: string, spot: CoinSpot) => {
    spots.set(key, spot);
    placed.push(spot);
  };
  // Preserve every valid landing before replacing displaced items on resize.
  for (const key of coins.rear) {
    const spot = resting.get(key);
    if (
      spot?.back &&
      spot.group === groups.get(key) &&
      spot.lane >= REAR_START &&
      spot.lane <= REAR_START + (groups.has(key) ? rollDepth : coinDepth) &&
      Math.abs(spot.x) <= half &&
      !clashes(spot, front)
    )
      reserve(key, spot);
  }
  // Place the larger rolls first. Sample several spots before accepting a
  // crowded one, keeping placement deterministic across redraws.
  for (const key of coins.rear) {
    if (spots.has(key)) continue;
    const group = groups.get(key);
    let spot: CoinSpot;
    for (let attempt = 0; ; attempt++) {
      spot = {
        back: true,
        x: (hashUnit(key, attempt * 2) - 0.5) * 2 * half,
        lane:
          REAR_START +
          hashUnit(key, attempt * 2 + 1) * (group ? rollDepth : coinDepth),
        group
      };
      if (!clashes(spot, placed)) break;
      if (attempt === 63) {
        spot = nearestLanding(spot, half, placed);
        break;
      }
    }
    reserve(key, spot);
  }
  return spots;
}
