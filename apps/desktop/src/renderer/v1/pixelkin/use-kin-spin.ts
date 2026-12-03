import {
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from "react";
import { KinSpin } from "../onboarding/kin-spin.js";
import { wakePixelkins } from "./stage.js";

const reducedMotion = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

// Every hardware sample behind a pointer move, falling back to the event.
const coalesced = (event: PointerEvent) => {
  const events = event.getCoalescedEvents?.() ?? [];
  return events.length ? events : [event];
};

// Drag a Kin sideways to spin it, as with the onboarding Kin; it springs back
// to face front. A drag doesn't count as a click, so it doesn't open anything.
export function useKinSpins() {
  const spins = useRef(new Map<string, KinSpin>());
  const pointer = useRef<number | null>(null);
  const frame = useRef(0);
  const captured = useRef<HTMLElement | null>(null);
  const stopWindow = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      stopWindow.current?.();
    },
    []
  );
  return (id: string) => {
    let spin = spins.current.get(id);
    if (!spin) {
      spin = new KinSpin();
      spins.current.set(id, spin);
    }
    const current = spin;
    // Anything that ends a drag (button up, the browser cancelling it, or the
    // pointer capture being taken away by a re-render) is a release: the Kin
    // keeps the momentum it was given rather than snapping back to the front.
    const finish = (pointerId: number, timeStamp: number) => {
      if (pointer.current !== pointerId) return;
      pointer.current = null;
      stopWindow.current?.();
      cancelAnimationFrame(frame.current);
      current.end(timeStamp, reducedMotion());
      const control = captured.current;
      captured.current = null;
      if (control?.hasPointerCapture?.(pointerId))
        control.releasePointerCapture(pointerId);
      wakePixelkins();
    };
    const handlers = {
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.button !== 0 || !event.isPrimary || pointer.current !== null)
          return;
        pointer.current = event.pointerId;
        const width = event.currentTarget.getBoundingClientRect().width;
        current.begin(event.clientX, event.timeStamp, width, current.angle);
        const control = event.currentTarget;
        captured.current = control;
        const pointerId = event.pointerId;
        control.setPointerCapture?.(pointerId);
        // A release anywhere in the window counts, even if the element lost
        // the pointer (re-render, re-rank) mid-drag.
        stopWindow.current?.();
        const onWindowEnd = (windowEvent: PointerEvent) => {
          if (windowEvent.pointerId === pointerId)
            finish(pointerId, windowEvent.timeStamp);
        };
        window.addEventListener("pointerup", onWindowEnd);
        window.addEventListener("pointercancel", onWindowEnd);
        stopWindow.current = () => {
          window.removeEventListener("pointerup", onWindowEnd);
          window.removeEventListener("pointercancel", onWindowEnd);
          stopWindow.current = null;
        };
        const checkDrag = () => {
          if (pointer.current !== pointerId) return;
          if (current.dragging) {
            frame.current = requestAnimationFrame(checkDrag);
          } else {
            pointer.current = null;
            stopWindow.current?.();
            if (control.hasPointerCapture?.(pointerId))
              control.releasePointerCapture(pointerId);
          }
        };
        frame.current = requestAnimationFrame(checkDrag);
        wakePixelkins();
      },
      onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
        if (pointer.current !== event.pointerId) return;
        // Every hardware sample since the last frame, for a truer velocity.
        for (const sample of coalesced(event.nativeEvent))
          current.move(sample.clientX, sample.timeStamp);
        wakePixelkins();
      },
      onPointerUp: (event: ReactPointerEvent<HTMLElement>) =>
        finish(event.pointerId, event.timeStamp),
      onPointerCancel: (event: ReactPointerEvent<HTMLElement>) =>
        finish(event.pointerId, event.timeStamp),
      onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) =>
        finish(event.pointerId, event.timeStamp),
      onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
        if (!current.moved) return;
        current.moved = false;
        event.preventDefault();
        event.stopPropagation();
      }
    };
    return { spin: current, handlers };
  };
}

/** One Kin to spin: its spin for `Pixelkin`, and the handlers for the
 * element it stands in. */
export function useKinSpin() {
  return useKinSpins()("kin");
}
