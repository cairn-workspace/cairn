import type { DueClock } from '../../apps/server/src/services/schedules/due-events.js';

export interface VirtualClock {
  advance: (ms: number) => void;
  elapsed: () => number;
  restore: () => void;
}

/** Offsets `Date.now` so server code that reads the wall clock sees time pass without waiting. */
export function installVirtualClock(
  options: { onAdvance?: (offsetMs: number) => void } = {},
): VirtualClock {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  Date.now = () => realNow() + offset;
  return {
    advance: (ms) => {
      offset += ms;
      options.onAdvance?.(offset);
    },
    elapsed: () => offset,
    restore: () => {
      Date.now = realNow;
    },
  };
}

export interface ManualDueClock extends DueClock {
  advance: (ms: number) => Promise<void>;
}

/** A scheduler `DueClock` whose timers fire only when the caller advances time. */
export function manualDueClock(startMs: number): ManualDueClock {
  let now = startMs;
  let nextHandle = 0;
  const timers = new Map<number, { at: number; callback: () => void | Promise<void> }>();
  return {
    now: () => now,
    setTimer(callback, delayMs) {
      nextHandle += 1;
      timers.set(nextHandle, { at: now + delayMs, callback });
      return nextHandle;
    },
    clearTimer(handle) {
      timers.delete(handle as number);
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        await due[1].callback();
      }
      now = target;
    },
  };
}
