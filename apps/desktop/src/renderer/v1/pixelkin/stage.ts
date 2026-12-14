import {
  CrowdGLRenderer,
  ItemRegistry,
  PixelkinPersonalities,
  kinMember,
  kinRestFrame,
  kinScene,
  kinReactionPose,
  kinSpinTransition,
  drawKinSpin,
  drawKinReactionProp,
  kinStageObject,
  kinStageSize,
  kinStageSurface,
  type KinReaction,
  type KinReactionOutcome,
  type Kin,
  type KinMember
} from "@koed-labs/kin-engine";
import { KIN_SPIN_FRONT, type KinSpin } from "../onboarding/kin-spin.js";
import type { KinResolution } from "../../../ipc/presentation-preferences-protocol.js";
import {
  currentKinResolution,
  subscribeKinResolution
} from "../../state/kin-resolution.js";

// Every Pixelkin shares one WebGL2 renderer: the renderer draws each Kin in
// turn and the result is copied into that Kin's own 2D canvas. One context per
// avatar would exhaust Chromium's WebGL context limit on busy screens.
type Personality = InstanceType<typeof PixelkinPersonalities.Controller>;
type ScreenPoint = { x: number; y: number };

/** What else a Kin finds worth looking at besides the pointer, asked of the
 * screen it stands on. `kin` is the Kin's canvas. */
export type PixelkinCuriosity = {
  /** Something moving it can't help watching (a thrown coin), or null. */
  lure: (kin: HTMLCanvasElement) => ScreenPoint | null;
  /** Things it glances at now and then, before looking back. */
  interests: (kin: HTMLCanvasElement) => readonly ScreenPoint[];
};

export type RecallCue = {
  kind: KinReaction;
  outcome: KinReactionOutcome | null;
  key: number | string;
  fromMs?: number;
  // Renderer time for a cue that keeps playing across remounts.
  startedAt?: number;
};

export type RecallTransition = {
  direction: "enter" | "leave";
  started: number;
  durationMs: number;
  // A vacant Home spot has no other character.
  other: { look: Kin; gradientTop?: string } | null;
};

export type PixelkinActor = {
  canvas: HTMLCanvasElement;
  size: number;
  presentation: "avatar" | "stage";
  resolution?: KinResolution;
  visible: boolean;
  animateUnfocused?: boolean;
  still?: boolean;
  gradientTop?: string;
  hopAt: number | null;
  transition?: Pick<
    RecallTransition,
    "direction" | "started" | "durationMs"
  > & {
    other: ReturnType<typeof prepareKin> | null;
    layer: HTMLCanvasElement;
  };
  reaction?: Pick<RecallCue, "kind" | "outcome"> & {
    started: number;
    layer: HTMLCanvasElement;
  };
  gaze: [number, number];
  // A screen-chosen gaze direction that overrides following the pointer.
  fixedGaze?: [number, number] | null;
  // Lets the Kin watch a lure and glance away from the pointer now and then.
  curiosity?: PixelkinCuriosity | null;
  // What it is glancing at instead of the pointer, each until its stage-clock
  // time; the next glance comes at `next`.
  glance?: { stops: { at: ScreenPoint; until: number }[]; next: number };
  // Draws the Kin smaller than its canvas (1 = the usual tight framing), so
  // turned arms stay inside.
  fit?: number;
  kin: Kin;
  member: KinMember;
  rest: ReturnType<typeof kinRestFrame>;
  personality: Personality;
  expression: string;
  // A screen-chosen mood (for example Home's states) overrides the personality.
  pinnedExpression: string | null;
  painted: number;
  // Turned by dragging, like the onboarding Kin; null when it can't be.
  spin: KinSpin | null;
  spunAt: number;
};

const TAU = Math.PI * 2;
const HOP = 1.1;
// The generator's pixel resolution; smaller Kin render with fewer pixels.
const MAX_PIXELS = 96;
// A curious Kin glances away every GLANCE_EVERY seconds or so, plus up to
// GLANCE_JITTER more, for GLANCE_FOR seconds plus up to GLANCE_LINGER more.
// It looks at up to GLANCE_STOPS things in that time, each after the first
// one of the GLANCE_NEAR nearest, so its eyes drift rather than dart.
const GLANCE_EVERY = 8;
const GLANCE_JITTER = 12;
const GLANCE_FOR = 1.5;
const GLANCE_LINGER = 1.5;
const GLANCE_STOPS = 3;
const GLANCE_NEAR = 3;
const actors = new Set<PixelkinActor>();
const items = new ItemRegistry();
let renderer: CrowdGLRenderer | null | undefined;
let readyFrame: Promise<void> | undefined;
let frame = 0;
let previous = 0;
let lastPaint = 0;
let clock = 0;
let pointer: { x: number; y: number } | null = null;
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let unsubscribeResolution: (() => void) | undefined;

function engine(): CrowdGLRenderer | null {
  if (renderer !== undefined) return renderer;
  renderer = null;
  if (typeof WebGL2RenderingContext === "undefined") return null;
  try {
    const created = new CrowdGLRenderer(items);
    if (!created.available) return null;
    created.canvas.addEventListener("webglcontextlost", () => {
      // Recreate on the next frame; actors keep their last painted image.
      if (renderer === created) renderer = undefined;
    });
    renderer = created;
    readyFrame = created.ready;
  } catch {
    renderer = null;
  }
  return renderer;
}

export const pixelkinEngineAvailable = () => engine() !== null;

/** The renderer every Pixelkin shares, for other art drawn with the Kin's
 * look (Conversation coins). Null without WebGL2. */
export const sharedKinRenderer = engine;

const reduced = () => reducedMotion?.matches ?? false;

export function createPixelkinActor(
  canvas: HTMLCanvasElement,
  kin: Kin,
  size: number,
  presentation: PixelkinActor["presentation"] = "avatar"
): PixelkinActor {
  const actor = {
    canvas,
    size,
    presentation,
    visible: true,
    hopAt: null,
    gaze: [0, 0],
    pinnedExpression: null,
    painted: clock,
    spin: null,
    spunAt: 0
  } as Partial<PixelkinActor> as PixelkinActor;
  setPixelkinKin(actor, kin);
  return actor;
}

function prepareKin(kin: Kin) {
  // A random phase keeps several Kin on one screen from blinking in unison.
  const member = kinMember(kin, { seed: kin.seed, phase: Math.random() * 3.6 });
  const rest = kinRestFrame(kin, { items });
  const equipped = member.items ?? [];
  const pending = equipped.filter((id) => items.needsBundledMesh(id));
  if (pending.length) {
    // Keep drawing the body while meshes load. The shared canvas is reused
    // immediately for the next Kin, so each draw needs its meshes up front.
    member.items = equipped.filter((id) => !items.needsBundledMesh(id));
    void Promise.allSettled(pending.map((id) => items.loadBundled(id))).then(
      () => {
        member.items = equipped.filter((id) => !items.needsBundledMesh(id));
        wakePixelkins();
      }
    );
  }
  return { member, rest };
}

export function setPixelkinTransition(
  actor: PixelkinActor,
  transition: RecallTransition,
  layer: HTMLCanvasElement
) {
  const { other, ...timing } = transition;
  const prepared = other ? prepareKin(other.look) : null;
  if (prepared) prepared.member.gradientComplement = other?.gradientTop;
  actor.transition = { ...timing, other: prepared, layer };
  actor.hopAt = null;
  wakePixelkins();
}

export function setPixelkinKin(actor: PixelkinActor, kin: Kin) {
  actor.kin = kin;
  Object.assign(actor, prepareKin(kin));
  actor.personality ??= new PixelkinPersonalities.Controller();
  actor.personality.select(kin.face.personality);
  actor.expression = actor.personality.update(0) ?? "neutral";
}

export function setPixelkinExpression(
  actor: PixelkinActor,
  expression: string | null
) {
  actor.pinnedExpression = expression;
  wakePixelkins();
}

/** Where a Kin looks: a curious Kin watches its lure, or something it is
 * glancing at for a moment, before the pointer. */
export function pixelkinLookTarget(
  actor: PixelkinActor,
  now: number,
  from: ScreenPoint | null,
  random: () => number = Math.random
): ScreenPoint | null {
  const curiosity = actor.curiosity;
  if (!curiosity) return from;
  const lure = curiosity.lure(actor.canvas);
  if (lure) return lure;
  // Kin start out of step, so they don't all look away at once.
  const glance = (actor.glance ??= {
    stops: [],
    next: now + random() * (GLANCE_EVERY + GLANCE_JITTER)
  });
  while (glance.stops.length && now >= glance.stops[0]!.until)
    glance.stops.shift();
  if (!glance.stops.length && now >= glance.next) {
    const duration = GLANCE_FOR + random() * GLANCE_LINGER;
    glance.stops = glancePath(curiosity.interests(actor.canvas), random).map(
      (at, index, path) => ({
        at,
        until: now + (duration * (index + 1)) / path.length
      })
    );
    glance.next = now + duration + GLANCE_EVERY + random() * GLANCE_JITTER;
  }
  if (glance.stops.length) return glance.stops[0]!.at;
  return from;
}

/** Two or three things to look at in turn: one at random, then each time
 * one of the few nearest to the last. */
function glancePath(
  interests: readonly ScreenPoint[],
  random: () => number
): ScreenPoint[] {
  if (!interests.length) return [];
  const left = [...interests];
  const pick = (index: number) => left.splice(index, 1)[0]!;
  const path = [pick(Math.floor(random() * left.length))];
  const stops = Math.min(
    2 + Math.floor(random() * (GLANCE_STOPS - 1)),
    interests.length
  );
  while (path.length < stops) {
    const last = path.at(-1)!;
    const near = left
      .map((point, index) => ({
        index,
        distance: Math.hypot(point.x - last.x, point.y - last.y)
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, GLANCE_NEAR);
    path.push(pick(near[Math.floor(random() * near.length)]!.index));
  }
  return path;
}

function aim(actor: PixelkinActor): [number, number] {
  if (reduced()) return [0, 0];
  const target = pixelkinLookTarget(actor, clock, pointer);
  if (!target) return [0, 0];
  const rect = actor.canvas.getBoundingClientRect();
  const dx = target.x - (rect.left + rect.width / 2),
    dy = target.y - (rect.top + rect.height / 2);
  const distance = Math.hypot(dx, dy);
  if (distance < rect.width * 0.35) return [0, 0];
  // Screen Y grows downward; the renderer’s gaze and pitch use upward Y.
  return [dx / distance, Math.max(-1, Math.min(1, -dy / distance))];
}

function paint(actor: PixelkinActor, gl: CrowdGLRenderer, canMove: boolean) {
  const context = actor.canvas.getContext("2d");
  if (!context) return;
  const motion = canMove && !reduced();
  const t = motion ? clock : 0;
  if (motion) {
    const next = actor.personality.update(clock - actor.painted);
    if (next) actor.expression = next;
  }
  actor.painted = clock;
  // The spin settles in real time, so it finishes even with reduced motion.
  const now = performance.now();
  const spin = actor.spin;
  if (spin && canMove) {
    spin.step(actor.spunAt ? (now - actor.spunAt) / 1000 : 0, !motion);
    actor.spunAt = spin.active || spin.startled > 0 ? now : 0;
  }
  const turned = spin?.active ? spin.angle - KIN_SPIN_FRONT : 0;
  const startled = (spin?.startled ?? 0) > 0.1;
  const spinning = spin?.active || startled;
  const cue = actor.reaction;
  // A manual spin overrides recall. Both cancel any capture hop, including
  // one already in flight, so it cannot resume halfway through a turn.
  if (spinning || cue || actor.transition) actor.hopAt = null;
  const hop =
    actor.hopAt === null || !motion ? -1 : (clock - actor.hopAt) / HOP;
  if (hop >= 1) actor.hopAt = null;
  const air = hop < 0 || hop >= 1 ? 0 : hop;
  const jump = 4 * air * (1 - air);
  const [gx, gy] = actor.fixedGaze ?? (canMove ? aim(actor) : actor.gaze);
  actor.gaze[0] += (gx - actor.gaze[0]) * 0.25;
  actor.gaze[1] += (gy - actor.gaze[1]) * 0.25;
  const pose =
    cue && !spinning
      ? kinReactionPose(cue.kind, now - cue.started, cue.outcome, !motion)
      : null;
  const fit = actor.fit ?? 1;
  actor.member.gradientComplement = actor.gradientTop;
  const object = kinStageObject(actor.member, actor.rest, {
    reaction: pose,
    time: motion ? t : undefined,
    gaze: actor.gaze,
    fit,
    expression:
      air > 0
        ? "joy"
        : startled
          ? "startled"
          : (actor.pinnedExpression ?? actor.expression)
  });
  object.y += jump * 0.22 * actor.rest.visualScale * fit;
  object.yaw += TAU * air + turned;

  const ratio = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
  const device = Math.round(actor.size * ratio);
  const zoom = Math.ceil(device / MAX_PIXELS);
  const stage = actor.presentation === "stage";
  const resolution = actor.resolution ?? currentKinResolution();
  const pixels = stage
    ? kinStageSize(actor.size, actor.size, resolution).width
    : Math.max(16, Math.round(device / zoom));
  const scene = kinScene({
    width: pixels,
    height: pixels,
    time: t,
    objects: [object]
  });
  if (stage) {
    actor.canvas.dataset.kinResolution = resolution;
    Object.assign(scene, kinStageSurface(-1.25), {
      paletteMode: undefined,
      outlineViewport: { width: actor.size, height: actor.size }
    });
  }
  const swap = actor.transition;
  if (swap) {
    swap.layer.hidden = true;
    if (!spinning) {
      const elapsed = now - swap.started;
      const entering = swap.direction === "enter";
      const other = swap.other
        ? kinStageObject(swap.other.member, swap.other.rest, {
            expression: "happy",
            fit
          })
        : object;
      const frame = kinSpinTransition(
        entering ? other : object,
        entering ? object : other,
        elapsed,
        {
          durationMs: swap.durationMs,
          reducedMotion: !motion
        }
      );
      // A spin into an empty spot grows out of the whirlwind itself.
      const vacant = !swap.other && elapsed < swap.durationMs / 2 === entering;
      scene.objects = vacant ? [] : frame.objects;
      if (frame.whirl) {
        scene.whirl = frame.whirl;
        drawKinSpin(swap.layer, frame.whirl, pixels, { ribbonsRendered: true });
        swap.layer.hidden = false;
      }
    }
  }
  gl.render(scene);
  // Mask artwork can complete after the first draw, including on still Kin.
  const ready = gl.ready;
  if (ready !== readyFrame) {
    readyFrame = ready;
    void ready.then(wakePixelkins, () => {});
  }
  // Stage Kin retain every rendered pixel; small avatars use integer zoom.
  const size = stage ? pixels : pixels * zoom;
  if (actor.canvas.width !== size) {
    actor.canvas.width = size;
    actor.canvas.height = size;
  } else context.clearRect(0, 0, size, size);
  context.imageSmoothingEnabled = false;
  context.drawImage(gl.canvas, 0, 0, pixels, pixels, 0, 0, size, size);
  if (cue) {
    cue.layer.hidden = !pose?.prop;
    if (pose?.prop) drawKinReactionProp(cue.layer, pose.prop, actor.kin, scene);
  }
}

// Regular Desktop Kin idle only while Koed has focus. A visible overlay Kin
// can opt in without changing focus tracking for other actors.
const windowInactive = () =>
  typeof document.hasFocus === "function" && !document.hasFocus();

const movesUnfocused = (actor: PixelkinActor) =>
  actor.animateUnfocused || !!actor.reaction || !!actor.transition;

function tick(now: number) {
  frame = 0;
  const inactive = windowInactive();
  if (document.hidden) {
    previous = 0;
    return;
  }
  if (previous && !reduced()) clock += Math.min((now - previous) / 1000, 0.05);
  previous = now;
  const visible = [...actors].filter((actor) => actor.visible);
  const canMove = (actor: PixelkinActor) =>
    !actor.still && (!inactive || movesUnfocused(actor));
  const moving = visible.filter(canMove);
  const turning = moving.some(({ spin }) => spin?.active);
  // Paint a still on wake, then redraw only actors allowed to move.
  if (!lastPaint || turning || now - lastPaint >= 32) {
    const paintable = lastPaint ? moving : visible;
    lastPaint = now;
    const gl = paintable.length ? engine() : null;
    if (gl)
      paintable
        .sort((a, b) => a.size - b.size)
        .forEach((actor) => paint(actor, gl, canMove(actor)));
  }
  const spinning = moving.some(
    ({ spin }) => spin && (spin.active || spin.startled > 0)
  );
  if (moving.length && (!reduced() || spinning))
    frame = requestAnimationFrame(tick);
  else previous = 0;
}

export function wakePixelkins() {
  if (!actors.size) return;
  lastPaint = 0;
  if (frame) return;
  frame = requestAnimationFrame(tick);
}

const onPointer = (event: PointerEvent) => {
  pointer = { x: event.clientX, y: event.clientY };
};
const onVisibility = () => {
  cancelAnimationFrame(frame);
  frame = 0;
  previous = 0;
  if (!document.hidden) wakePixelkins();
};
const onWindowBlur = () => {
  if (
    [...actors].some(
      (actor) => actor.visible && !actor.still && movesUnfocused(actor)
    )
  )
    return;
  cancelAnimationFrame(frame);
  frame = 0;
  previous = 0;
};

function start() {
  unsubscribeResolution = subscribeKinResolution(wakePixelkins);
  reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  reducedMotion?.addEventListener("change", wakePixelkins);
  observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => {
          for (const entry of entries)
            for (const actor of actors)
              if (actor.canvas === entry.target)
                actor.visible = entry.isIntersecting;
          wakePixelkins();
        });
  window.addEventListener("pointermove", onPointer, { passive: true });
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", wakePixelkins);
  document.addEventListener("visibilitychange", onVisibility);
}

function stop() {
  unsubscribeResolution?.();
  unsubscribeResolution = undefined;
  cancelAnimationFrame(frame);
  frame = 0;
  previous = 0;
  reducedMotion?.removeEventListener("change", wakePixelkins);
  observer?.disconnect();
  observer = null;
  pointer = null;
  window.removeEventListener("pointermove", onPointer);
  window.removeEventListener("blur", onWindowBlur);
  window.removeEventListener("focus", wakePixelkins);
  document.removeEventListener("visibilitychange", onVisibility);
}

export function addPixelkin(
  actor: PixelkinActor,
  { animateUnfocused = false, still = false } = {}
) {
  if (!actors.size) start();
  actor.animateUnfocused = animateUnfocused;
  actor.still = still;
  actors.add(actor);
  observer?.observe(actor.canvas);
  wakePixelkins();
  return () => {
    actors.delete(actor);
    observer?.unobserve(actor.canvas);
    if (!actors.size) stop();
  };
}

export function hopPixelkin(actor: PixelkinActor) {
  if (actor.transition || actor.reaction || actor.spin?.active) return;
  if (!reduced()) actor.hopAt = clock;
  wakePixelkins();
}
