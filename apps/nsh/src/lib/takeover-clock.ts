import { cleanup, effect, reduceMotion, signal, untracked } from "nsh";
import { clamp } from "./curves";
import { TAKEOVER_MS } from "./takeover-motion";

export function takeoverClock(controlling: () => boolean, stillMoving: (now: number) => boolean = () => false) {
  const moved = signal(untracked(controlling) ? TAKEOVER_MS : 0);
  let frame: number | undefined;
  let last = 0;
  const run = () => {
    if (frame === undefined) frame = requestAnimationFrame(step);
  };
  const step = () => {
    frame = undefined;
    const now = Date.now();
    const target = controlling() ? TAKEOVER_MS : 0;
    const by = Math.min(50, now - last);
    last = now;
    const at = untracked(moved);
    if (at !== target) moved.set(reduceMotion() ? target : clamp(at + (target > at ? by : -by), 0, TAKEOVER_MS));
    if (stillMoving(now) || untracked(moved) !== target) run();
  };
  const wake = () => {
    if (frame !== undefined) return;
    last = Date.now();
    run();
  };
  cleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
  effect(() => {
    void controlling();
    untracked(wake);
  });
  return { moved, wake };
}
