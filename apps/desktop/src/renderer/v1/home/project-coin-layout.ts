import { hashUnit } from "./home-floor-layout.js";
import type { StageLayout } from "./stage-layout.js";

type Point = { x: number; y: number };
export type Field = Point & { rx: number; ry: number };
export const insideField = (field: Field, x: number, y: number) =>
  ((x - field.x) / field.rx) ** 2 + ((y - field.y) / field.ry) ** 2 <= 1;

// Try a handful of stable, irregular positions. Keep existing coins where
// they are on refresh, including positions chosen by a throw.
export function scatter(
  keys: string[],
  field: Field,
  previous: ReadonlyMap<string, Point>
) {
  const spots = new Map<string, Point>();
  for (const key of keys) {
    const old = previous.get(key);
    if (old && insideField(field, old.x, old.y)) spots.set(key, old);
  }
  for (const key of keys) {
    if (spots.has(key)) continue;
    let best = { x: field.x, y: field.y },
      clearance = -1;
    for (let i = 0; i < 64; i++) {
      const angle = hashUnit(key, i * 2) * Math.PI * 2;
      const radius =
        Math.sqrt(hashUnit(key, i * 2 + 1)) * (keys.length === 1 ? 0.36 : 1);
      const x = field.x + field.rx * radius * Math.cos(angle);
      const y = field.y + field.ry * radius * Math.sin(angle);
      let gap = Infinity;
      for (const p of spots.values())
        gap = Math.min(
          gap,
          Math.max(Math.abs(p.x - x) / 24, Math.abs(p.y - y) / 17)
        );
      if (gap > clearance) {
        best = { x, y };
        clearance = gap;
      }
      if (gap >= 1) break;
    }
    spots.set(key, best);
  }
  return spots;
}

// Floor and keycaps have already been reserved. Labels and coins keep
// their pixel sizes while the Kins scale into the remaining space.
export function projectLayout(
  width: number,
  room: number,
  base: number,
  count: number,
  paired = count === 2
): StageLayout {
  const scale = Math.min(1.25, width / 790, room / 408);
  const rear = count - 3;
  const placements = Array.from({ length: count }, (_, i) => {
    const point = (x: number, y: number, size: number) => ({
      x: Math.round(x * width),
      bottom: Math.round(base + y),
      size: Math.round(size * scale)
    });
    const back = i - 3;
    if (back >= 0) {
      const x = (back - (rear - 1) / 2) * Math.min(0.9 / rear, 0.29);
      return point(x, room * 0.68 - Math.abs(x) * room * 0.12, 65);
    }
    const lift = room * (rear > 0 ? 0.074 : 0.25);
    // A visiting Chief stands behind a pair without displacing either Kin.
    if (paired && i === 2) return point(0, room * 0.7, 65);
    if (paired)
      return point(i === 0 ? -0.19 : 0.19, lift + i * 20, i === 0 ? 134 : 100);
    return point(
      [0, -0.3, 0.3][i]!,
      lift + (i === 0 ? 0 : room * 0.085),
      i === 0 ? 132 : 94
    );
  });
  const lead = placements[0]!;
  return {
    placements,
    scale,
    spot: {
      x: lead.x,
      bottom: lead.bottom + 94,
      size: lead.size
    }
  };
}
