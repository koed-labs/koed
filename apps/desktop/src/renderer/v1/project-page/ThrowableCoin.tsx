import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from "react";

type Point = { x: number; y: number };
type Flight = Point & { z: number; angle: number; mode: "held" | "flying" };
export type CoinPose = { airborne: boolean; angle: number };
export type CoinLaunch = { origin: Point; vx: number; vy: number; vz: number };

/** How a thing moves when thrown, with the same gravity, bounce and floor
 * friction as Home's coins. A coin is light: it follows the hand, flies and
 * bounces. A roll of coins is heavy: it lags behind the hand, is thrown a
 * third as hard, barely bounces and soon grinds to a halt. */
const LIGHT = {
  /** How much of the hand's movement it follows each step. */
  follow: 1,
  /** How much of the hand's speed a throw keeps. */
  strength: 1,
  bounce: 0.48,
  friction: 5,
  /** Turns per second, in radians, per pixel per second across. */
  spin: 0.024
};
const HEAVY: typeof LIGHT = {
  follow: 0.25,
  strength: 0.35,
  bounce: 0.12,
  friction: 12,
  spin: 0
};
const GRAVITY = 2400;
const WALL_BOUNCE = 0.55;
const MAX_SPEED = 3200;
/** Coming down slower than this, it stops bouncing and slides. */
const BOUNCE_SPEED = 90;
/** Sliding slower than this, it has stopped. */
const STOP_SPEED = 12;
/** How much movement is kept for measuring a throw: by elapsed time, since
 * a 1,000 Hz mouse sends hundreds of samples a quarter second. */
const SAMPLE_WINDOW_MS = 250;
/** A throw takes the fastest movement over the last this-many ms. */
const THROW_WINDOW_MS = 200;
/** Held still this long before letting go: dropped, not thrown. */
const STILL_MS = 120;
/** A press that moves less than this is a click. */
const DRAG_START = 4;
/** How far inside its area's edge a coin that stopped outside lands. */
const EDGE_CLEARANCE = 14;
/** However a flight goes, it ends by then, in its area. */
const MAX_FLIGHT_MS = 8000;

// Every hardware sample behind a pointer move, falling back to the event.
const coalesced = (event: PointerEvent) => {
  const events = event.getCoalescedEvents?.() ?? [];
  return events.length ? events : [event];
};

const reducedMotion = () =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Where a coin that stopped at `landing` belongs: there, if that is in its
 * area, or else the nearest point back towards home that is inside, a
 * little further in.
 */
export function restingSpot(
  landing: Point,
  home: Point,
  contains: (x: number, y: number) => boolean
): Point {
  if (contains(landing.x, landing.y)) return landing;
  const length = Math.hypot(home.x - landing.x, home.y - landing.y);
  if (length < 1) return home;
  const at = (t: number) => ({
    x: landing.x + (home.x - landing.x) * t,
    y: landing.y + (home.y - landing.y) * t
  });
  // Walk back towards home until inside, then refine the edge.
  const steps = 64;
  for (let i = 1; i <= steps; i++) {
    let inside = i / steps;
    if (!contains(at(inside).x, at(inside).y)) continue;
    let outside = (i - 1) / steps;
    for (let j = 0; j < 8; j++) {
      const mid = (inside + outside) / 2;
      if (contains(at(mid).x, at(mid).y)) inside = mid;
      else outside = mid;
    }
    // A little further in, so it rests clear of the edge.
    return at(Math.min(1, inside + EDGE_CLEARANCE / length));
  }
  return home;
}

/**
 * A coin, or a roll of coins, on the Project floor that can be picked up
 * and thrown, moving as Home's coins do: lift it and it rises off its spot
 * on the floor; let go and it flies with the throw, falls under gravity,
 * bounces lower each time and slides to a stop. Stopped in its area, it
 * rests there. Stopped outside it, it hops back in, along the same gravity,
 * to the nearest spot just inside the edge, so it always ends up in its
 * own area, near where it was thrown.
 */
export function ThrowableCoin({
  id,
  spot,
  home,
  contains,
  size,
  heavy = false,
  className = "v1-project-coin",
  face,
  tip,
  label,
  dim,
  selected = false,
  preview,
  launch,
  onSelect,
  onRest,
  onAway
}: {
  id?: string;
  /** Where it lies now. */
  spot: Point;
  /** Its own place in its area, the way back in if a throw goes wide. */
  home: Point;
  /** Whether a floor point is in its area. */
  contains: (x: number, y: number) => boolean;
  /** The floor's size, whose sides and top it bounces off. */
  size: { width: number; height: number };
  /** A roll of coins: hard to throw and quick to stop. */
  heavy?: boolean;
  className?: string;
  face: (pose: CoinPose) => ReactNode;
  tip: ReactNode;
  /** Without `onSelect` it can only be thrown, and is hidden from assistive
   * technology. */
  label?: string;
  dim: boolean;
  selected?: boolean;
  preview?: string | undefined;
  launch?: CoinLaunch | undefined;
  onSelect?: () => void;
  /** Where it came to rest after a throw. */
  onRest: (x: number, y: number) => void;
  /** True while it is held or in the air. */
  onAway: (away: boolean) => void;
}) {
  const feel = heavy ? HEAVY : LIGHT;
  const ref = useRef<HTMLElement>(null);
  const [flight, setFlight] = useState<Flight | null>(null);
  // x across the floor, y its depth (where it lies), z its height above it.
  // A throw moves x and z, as on Home; depth only changes as it is dragged
  // forward, or as it hops back into its area.
  const body = useRef({
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    spin: 0,
    angle: 0
  });
  const press = useRef<{
    x: number;
    y: number;
    id: number;
    caught: boolean;
  } | null>(null);
  const dragged = useRef(false);
  const samples = useRef<{ t: number; x: number; y: number }[]>([]);
  const frame = useRef(0);
  // The latest props, for a flight already under way.
  const latest = useRef({ home, contains, size, onRest, onAway });
  latest.current = { home, contains, size, onRest, onAway };
  // Window listeners for the end of a drag, removed when it ends.
  const stopWindow = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      stopWindow.current?.();
    },
    []
  );

  const toFloor = (clientX: number, clientY: number) => {
    const rect = ref.current?.parentElement?.getBoundingClientRect();
    return rect
      ? { x: clientX - rect.left, y: clientY - rect.top }
      : { x: spot.x, y: spot.y };
  };

  const rest = (x: number, y: number, remember = true) => {
    cancelAnimationFrame(frame.current);
    setFlight(null);
    latest.current.onAway(false);
    if (remember) latest.current.onRest(Math.round(x), Math.round(y));
  };

  const fly = (settleAtHome = false) => {
    const started = performance.now();
    let last = started;
    // Set while it hops back into its area from outside.
    let hopping = false;
    const step = (now: number) => {
      const dt = Math.max(0, Math.min((now - last) / 1000, 0.032));
      last = now;
      const { home, contains, size } = latest.current;
      const c = body.current;
      c.vz -= GRAVITY * dt;
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.z += c.vz * dt;
      c.angle += c.spin * dt;
      // Off the floor's sides, and the top of the stage.
      if (c.x < 12 || c.x > size.width - 12) {
        c.x = Math.max(12, Math.min(size.width - 12, c.x));
        c.vx = -c.vx * WALL_BOUNCE;
      }
      if (c.y < 16 || c.y > size.height - 12) {
        c.y = Math.max(16, Math.min(size.height - 12, c.y));
        c.vy = -c.vy * WALL_BOUNCE;
      }
      const ceiling = c.y - 16;
      if (c.z > ceiling) {
        c.z = ceiling;
        c.vz = -Math.abs(c.vz) * WALL_BOUNCE;
      }
      if (c.z <= 0) {
        c.z = 0;
        if (hopping) {
          if (settleAtHome) return rest(home.x, home.y, false);
          // Back in its area: it stops going sideways where it lands.
          hopping = false;
          c.vx = c.vy = 0;
        }
        if (c.vz < -BOUNCE_SPEED) {
          // Each bounce keeps less energy and slows the spin.
          c.vz = -c.vz * feel.bounce;
          c.vx *= 0.8;
          c.vy *= 0.8;
          c.spin *= 0.6;
        } else {
          // Sliding: friction slows it and the spin dies away.
          c.vz = 0;
          const keep = Math.max(0, 1 - feel.friction * dt);
          c.vx *= keep;
          c.vy *= keep;
          c.spin *= keep;
          if (Math.hypot(c.vx, c.vy) < STOP_SPEED) {
            if (!settleAtHome && contains(c.x, c.y)) return rest(c.x, c.y);
            // Stopped outside its area: it hops back in, landing just
            // inside the edge, under the same gravity.
            const to = settleAtHome
              ? home
              : restingSpot({ x: c.x, y: c.y }, home, contains);
            const distance = Math.hypot(to.x - c.x, to.y - c.y);
            const time = Math.min(0.7, 0.3 + distance / 1600);
            c.vx = (to.x - c.x) / time;
            c.vy = (to.y - c.y) / time;
            c.vz = (GRAVITY * time) / 2;
            c.spin = c.vx * feel.spin * 0.5;
            hopping = true;
          }
        }
      }
      if (now - started > MAX_FLIGHT_MS) {
        if (settleAtHome) return rest(home.x, home.y, false);
        const to = restingSpot({ x: c.x, y: c.y }, home, contains);
        return rest(to.x, to.y);
      }
      const down = c.z === 0 && c.vz === 0;
      setFlight({
        mode: "flying",
        x: c.x,
        y: c.y,
        z: c.z,
        angle: down ? 0 : c.angle
      });
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  };

  const launchCoin = useEffectEvent(({ origin, vx, vy, vz }: CoinLaunch) => {
    Object.assign(body.current, {
      ...origin,
      z: 0,
      angle: 0,
      vx,
      vy,
      vz,
      spin: vx * feel.spin
    });
    setFlight({ ...origin, z: 0, angle: 0, mode: "flying" });
    fly(true);
  });
  useLayoutEffect(() => {
    if (!launch || reducedMotion()) return;
    launchCoin(launch);
    return () => cancelAnimationFrame(frame.current);
  }, [launch]);

  // Anything that ends a drag (the button coming up anywhere, the browser
  // cancelling it, or the pointer capture being taken away by a re-render)
  // is a release, so a coin is never left stuck where it was held.
  const release = (pointerId: number, time: number) => {
    const held = press.current;
    if (held?.id !== pointerId) return;
    press.current = null;
    stopWindow.current?.();
    if (ref.current?.hasPointerCapture?.(held.id))
      ref.current.releasePointerCapture(held.id);
    if (!dragged.current && !held.caught) return;
    const { home, contains } = latest.current;
    const c = body.current;
    if (reducedMotion()) {
      const at = restingSpot({ x: c.x, y: c.y }, home, contains);
      return rest(at.x, at.y);
    }
    // A hand slows before letting go, so throw with the fastest recent
    // movement, not the last (slowest) samples, as Home's coins do. Samples
    // carry the hardware's times, so a busy main thread doesn't distort it.
    const recent = samples.current.filter((s) => time - s.t < THROW_WINDOW_MS);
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
    // Up the screen is up into the air, as on Home.
    c.vx = clamp(vx);
    c.vy = 0;
    c.vz = clamp(-vy);
    c.spin = c.vx * feel.spin;
    fly();
  };
  // Window listeners call the latest release, not a stale render's.
  const releaseRef = useRef(release);
  releaseRef.current = release;

  const away = flight !== null;
  const Element = onSelect ? "button" : "span";
  return (
    <>
      {flight && flight.z > 1 && (
        <span
          className="v1-project-coin-shadow"
          data-heavy={heavy ? "" : undefined}
          style={{ left: flight.x, top: flight.y }}
          aria-hidden="true"
        />
      )}
      <Element
        id={id}
        ref={ref as never}
        {...(onSelect
          ? { type: "button", "aria-label": label, "aria-pressed": selected }
          : { "aria-hidden": true })}
        className={`${className} v1-coin-host`}
        data-dim={dim && !away ? "" : undefined}
        data-preview={preview}
        data-selected={selected ? "" : undefined}
        data-motion={flight?.mode}
        style={{
          left: flight ? flight.x : spot.x,
          top: flight ? flight.y - flight.z : spot.y,
          zIndex: away ? 1600 : Math.round(spot.y)
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || press.current) return;
          cancelAnimationFrame(frame.current);
          press.current = {
            x: event.clientX,
            y: event.clientY,
            id: event.pointerId,
            caught: Boolean(flight)
          };
          dragged.current = false;
          samples.current = [];
          const c = body.current;
          // Caught mid-air, it is held where it is.
          if (!flight) Object.assign(c, { x: spot.x, y: spot.y, z: 0 });
          event.currentTarget.setPointerCapture?.(event.pointerId);
          // A release anywhere in the window counts, even if the coin lost
          // the pointer capture.
          stopWindow.current?.();
          const pointerId = event.pointerId;
          const onWindowEnd = (windowEvent: PointerEvent) => {
            if (windowEvent.pointerId === pointerId)
              releaseRef.current(pointerId, windowEvent.timeStamp);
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
          const held = press.current;
          if (!held || held.id !== event.pointerId) return;
          if (
            !dragged.current &&
            Math.hypot(event.clientX - held.x, event.clientY - held.y) <
              DRAG_START
          )
            return;
          if (!dragged.current) {
            dragged.current = true;
            latest.current.onAway(true);
          }
          const c = body.current;
          // Every hardware sample since the last frame, for a truer throw.
          for (const sample of coalesced(event.nativeEvent)) {
            const at = toFloor(sample.clientX, sample.clientY);
            // A heavy roll drags behind the hand.
            const x = c.x + (at.x - c.x) * feel.follow;
            const screenY = c.y - c.z + (at.y - (c.y - c.z)) * feel.follow;
            // Lifted, it rises above its spot on the floor; drawn forward,
            // it moves along the floor towards the viewer.
            c.x = x;
            if (screenY > c.y) c.y = screenY;
            c.z = c.y - screenY;
            samples.current.push({ t: sample.timeStamp, x, y: screenY });
          }
          const newest = samples.current.at(-1)!.t;
          samples.current = samples.current.filter(
            (s) => newest - s.t <= SAMPLE_WINDOW_MS
          );
          c.angle = 0;
          setFlight({ mode: "held", x: c.x, y: c.y, z: c.z, angle: 0 });
        }}
        onPointerUp={(event) => release(event.pointerId, event.timeStamp)}
        onPointerCancel={(event) => release(event.pointerId, event.timeStamp)}
        onLostPointerCapture={(event) =>
          release(event.pointerId, event.timeStamp)
        }
        onClick={(event) => {
          const endedDrag = dragged.current;
          dragged.current = false;
          // A pointer click that ends a throw doesn't select. A keyboard
          // activation still works if the last drag produced no click.
          if (endedDrag && event.detail > 0) {
            event.preventDefault();
            return;
          }
          onSelect?.();
        }}
      >
        {face({
          airborne: !!flight && (flight.mode === "held" || flight.z > 0),
          angle: flight?.angle ?? 0
        })}
        {!away && tip}
      </Element>
    </>
  );
}
