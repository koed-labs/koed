// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThrowableCoin, restingSpot } from "./ThrowableCoin.js";

let root: Root;
let host: HTMLElement;
let frames: Map<number, FrameRequestCallback>;
let frameId: number;
let clock: number;
beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  frames = new Map();
  frameId = 0;
  clock = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++frameId, cb);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The coin's area: a box around its home at (150, 75).
const area = { left: 100, right: 200, top: 50, bottom: 110 };
const contains = (x: number, y: number) =>
  x >= area.left && x <= area.right && y >= area.top && y <= area.bottom;

const render = (
  handlers: {
    onRest?: (x: number, y: number) => void;
    onSelect?: () => void;
    onAway?: (away: boolean) => void;
  },
  heavy = false
) =>
  act(async () =>
    root.render(
      <ThrowableCoin
        spot={{ x: 150, y: 75 }}
        home={{ x: 150, y: 75 }}
        contains={contains}
        size={{ width: 2000, height: 400 }}
        heavy={heavy}
        face={() => null}
        tip={null}
        label="A coin"
        dim={false}
        onSelect={handlers.onSelect ?? (() => {})}
        onRest={handlers.onRest ?? (() => {})}
        onAway={handlers.onAway ?? (() => {})}
      />
    )
  );
const coin = () => host.querySelector("button")!;
const pointer = (type: string, x: number, y: number, time: number) =>
  act(async () => {
    const event = new PointerEvent(type, {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: x,
      clientY: y
    });
    Object.defineProperty(event, "timeStamp", { value: time });
    coin().dispatchEvent(event);
  });
/** Drags the coin through `xs` along y = 75, a frame apart, and lets go. */
const throwThrough = async (xs: number[]) => {
  await pointer("pointerdown", 150, 75, 0);
  for (const [i, x] of xs.entries())
    await pointer("pointermove", x, 75, 16 * (i + 1));
  await pointer("pointerup", xs.at(-1)!, 75, 16 * xs.length + 2);
};
/** Runs the flight a frame at a time, recording how far right it goes. */
const runFlight = async (
  limit = 800,
  position = () => parseFloat(coin().style.left)
) => {
  const points: number[] = [];
  for (let i = 0; i < limit && frames.size; i++) {
    const [id, next] = frames.entries().next().value!;
    frames.delete(id);
    clock += 16;
    await act(async () => next(clock));
    points.push(position());
  }
  return points;
};

it("a coin thrown out of its area flies on, then comes back to rest near where it was aimed", async () => {
  const onRest = vi.fn();
  const onAway = vi.fn();
  await render({ onRest, onAway });
  await throwThrough([170, 210, 250]);
  const xs = await runFlight();
  // Its momentum carries it well past the area's edge first.
  expect(Math.max(...xs)).toBeGreaterThan(area.right + 60);
  expect(onRest).toHaveBeenCalledTimes(1);
  const [x, y] = onRest.mock.calls[0]!;
  expect(contains(x, y)).toBe(true);
  // Back at the side it was thrown to, not at home.
  expect(x).toBeGreaterThan(175);
  expect(onAway.mock.calls).toEqual([[true], [false]]);
});

it("a gentle throw within its area rests where it slides to", async () => {
  const onRest = vi.fn();
  await render({ onRest });
  await throwThrough([152, 156, 160]);
  await runFlight();
  const [x, y] = onRest.mock.calls[0]!;
  expect(contains(x, y)).toBe(true);
  expect(x).toBeGreaterThan(165);
});

it("a heavy roll lags the hand, barely flies, and still ends in its area", async () => {
  const light = vi.fn();
  await render({ onRest: light });
  await throwThrough([170, 210, 250]);
  const lightPath = await runFlight();
  act(() => root.unmount());
  root = createRoot(host);
  const heavy = vi.fn();
  await render({ onRest: heavy }, true);
  await throwThrough([170, 210, 250]);
  const heavyPath = await runFlight();
  expect(Math.max(...heavyPath)).toBeLessThan(Math.max(...lightPath) - 100);
  const [x, y] = heavy.mock.calls[0]!;
  expect(contains(x, y)).toBe(true);
});

it("flicked up, a coin rises and falls back to its spot on the floor, as on Home", async () => {
  const onRest = vi.fn();
  await render({ onRest });
  await pointer("pointerdown", 150, 75, 0);
  for (const [i, y] of [60, 40, 20].entries())
    await pointer("pointermove", 150, y, 16 * (i + 1));
  await pointer("pointerup", 150, 20, 50);
  const tops = await runFlight(800, () => parseFloat(coin().style.top));
  // It goes on rising after it is let go, then comes down under gravity.
  expect(Math.min(...tops)).toBeLessThan(20);
  const [x, y] = onRest.mock.calls[0]!;
  expect(Math.abs(x - 150)).toBeLessThan(2);
  expect(y).toBe(75);
});

it("a button-up outside the coin still throws it", async () => {
  const onRest = vi.fn();
  await render({ onRest });
  await pointer("pointerdown", 150, 75, 0);
  for (const [i, x] of [170, 210, 250].entries())
    await pointer("pointermove", x, 75, 16 * (i + 1));
  // The coin lost the pointer capture: the button comes up elsewhere.
  await act(async () => {
    const event = new PointerEvent("pointerup", {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: 250,
      clientY: 75
    });
    Object.defineProperty(event, "timeStamp", { value: 50 });
    document.body.dispatchEvent(event);
  });
  const xs = await runFlight();
  expect(Math.max(...xs)).toBeGreaterThan(area.right + 60);
  expect(onRest).toHaveBeenCalledTimes(1);
});

it("losing the pointer capture mid-drag throws the coin instead of leaving it held", async () => {
  const onRest = vi.fn();
  await render({ onRest });
  await pointer("pointerdown", 150, 75, 0);
  for (const [i, x] of [170, 210, 250].entries())
    await pointer("pointermove", x, 75, 16 * (i + 1));
  await pointer("lostpointercapture", 250, 75, 50);
  const xs = await runFlight();
  expect(Math.max(...xs)).toBeGreaterThan(area.right + 60);
  expect(onRest).toHaveBeenCalledTimes(1);
  expect(coin().dataset.motion).toBeUndefined();
});

it("a coin held still before letting go is dropped, not thrown", async () => {
  const onRest = vi.fn();
  await render({ onRest });
  await pointer("pointerdown", 150, 75, 0);
  await pointer("pointermove", 170, 75, 16);
  await pointer("pointermove", 180, 75, 32);
  // Held there for half a second, then let go.
  await pointer("pointerup", 180, 75, 532);
  const xs = await runFlight();
  expect(Math.max(...xs)).toBeLessThan(185);
  const [x, y] = onRest.mock.calls[0]!;
  expect(contains(x, y)).toBe(true);
});

it("a press without a drag selects the coin and throws nothing", async () => {
  const onSelect = vi.fn();
  const onRest = vi.fn();
  await render({ onSelect, onRest });
  await pointer("pointerdown", 150, 75, 0);
  await pointer("pointerup", 150, 75, 40);
  await act(async () => coin().click());
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(frames.size).toBe(0);
  expect(onRest).not.toHaveBeenCalled();
});

it("lets a caught coin fall after it is released without another drag", async () => {
  const onRest = vi.fn();
  await render({ onRest });
  await pointer("pointerdown", 150, 75, 0);
  await pointer("pointermove", 150, 55, 16);
  await pointer("pointermove", 150, 22, 32);
  await pointer("pointerup", 150, 22, 34);
  await runFlight(1);
  await pointer("pointerdown", 150, 10, 60);
  expect(frames.size).toBe(0);
  await pointer("pointerup", 150, 10, 61);
  await runFlight();
  expect(onRest).toHaveBeenCalledWith(150, 75);
  expect(coin().dataset.motion).toBeUndefined();
});

it("keeps keyboard selection available after a drag that didn't generate a click", async () => {
  const onSelect = vi.fn();
  await render({ onSelect });
  await throwThrough([163, 176, 189]);
  await act(async () => coin().click());
  expect(onSelect).toHaveBeenCalledTimes(1);
});

describe("restingSpot", () => {
  const home = { x: 150, y: 75 };
  it("keeps a landing inside the area", () => {
    expect(restingSpot({ x: 120, y: 60 }, home, contains)).toEqual({
      x: 120,
      y: 60
    });
  });
  it("brings a wide landing back just inside the edge it crossed", () => {
    const spot = restingSpot({ x: 900, y: 75 }, home, contains);
    expect(contains(spot.x, spot.y)).toBe(true);
    expect(spot.x).toBeGreaterThan(area.right - 20);
    expect(spot.x).toBeLessThan(area.right);
  });
});
