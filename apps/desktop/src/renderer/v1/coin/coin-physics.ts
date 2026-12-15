/** How a thing moves when thrown, with the same gravity, bounce and floor
 * friction as Home's coins. A coin is light: it follows the hand, flies and
 * bounces. A roll of coins is heavy: it lags behind the hand, is thrown a
 * third as hard, barely bounces and soon grinds to a halt. */
export const LIGHT = {
  /** How much of the hand's movement it follows each step. */
  follow: 1,
  /** How much of the hand's speed a throw keeps. */
  strength: 1,
  bounce: 0.48,
  friction: 5,
  /** Turns per second, in radians, per pixel per second across. */
  spin: 0.024
};
export const HEAVY: typeof LIGHT = {
  follow: 0.25,
  strength: 0.35,
  bounce: 0.12,
  friction: 12,
  spin: 0
};
export const GRAVITY = 2400;
export const WALL_BOUNCE = 0.55;
const MAX_SPEED = 3200;
/** Coming down slower than this, it stops bouncing and slides. */
export const BOUNCE_SPEED = 90;
/** Sliding slower than this, it has stopped. */
export const STOP_SPEED = 12;
/** How much movement is kept for measuring a throw: by elapsed time, since
 * a 1,000 Hz mouse sends hundreds of samples a quarter second. */
export const SAMPLE_WINDOW_MS = 250;
/** A throw takes the fastest movement over the last this-many ms. */
const THROW_WINDOW_MS = 200;
/** Held still this long before letting go: dropped, not thrown. */
const STILL_MS = 120;
/** A press that moves less than this is a click. */
export const DRAG_START = 4;
export function throwVelocity(
  samples: readonly { t: number; x: number; y: number }[],
  time: number,
  feel: typeof LIGHT
) {
  // A hand slows before letting go, so throw with the fastest recent
  // movement, not the last (slowest) samples, as Home's coins do. Samples
  // carry the hardware's times, so a busy main thread doesn't distort it.
  const recent = samples.filter((s) => time - s.t < THROW_WINDOW_MS);
  let vx = 0;
  let vy = 0;
  recent.forEach((to, index) => {
    const before = recent.slice(0, index);
    // Prefer a baseline 24ms back; a short flick uses what span it has.
    const from =
      [...before].reverse().find((s) => to.t - s.t >= 24) ??
      before.find((s) => to.t - s.t >= 6);
    if (!from) return;
    const seconds = (to.t - from.t) / 1000;
    const sx = (to.x - from.x) / seconds;
    const sy = (to.y - from.y) / seconds;
    if (Math.hypot(sx, sy) > Math.hypot(vx, vy)) [vx, vy] = [sx, sy];
  });
  // Held still before letting go: dropped where it is, not thrown.
  if (!recent.length || time - recent.at(-1)!.t > STILL_MS) vx = vy = 0;
  const clamp = (v: number) =>
    Math.max(-MAX_SPEED, Math.min(MAX_SPEED, v)) * feel.strength;
  return { vx: clamp(vx), vy: clamp(-vy) };
}
