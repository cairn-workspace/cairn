import { createMotion, effect, type JSX, reduceMotion, signal, untracked, View, type ViewRef } from "nsh";

export const REVEAL_MS = 200;
const REVEAL_LAYOUT = { type: "easeOut", duration: REVEAL_MS } as const;

export function Reveal(props: { open: boolean; testID?: string; onClosed?: () => void; children?: JSX.Element }) {
  const natural = signal(0);
  const moving = signal(true);
  const motion = createMotion({ initial: { opacity: 0 } });
  let frame: ViewRef | undefined;
  const slide = () => {
    if (!reduceMotion()) frame?.animateLayout(REVEAL_LAYOUT);
  };
  effect(() => {
    const open = props.open;
    untracked(() => {
      if (!untracked(moving)) queueMicrotask(() => moving.set(true));
      slide();
      void motion.play({ keyframes: { opacity: [open ? 1 : 0] }, duration: REVEAL_MS, easing: "easeOut" }).then(({ finished }) => {
        if (!finished) return;
        moving.set(!open);
        if (!open) props.onClosed?.();
      });
    });
  });
  return (
    <View
      testID={props.testID}
      ref={(ref) => {
        frame = ref ?? undefined;
      }}
      style={{ height: props.open ? natural() : 0, opacity: motion.opacity }}
      class={`w-full ${moving() ? "overflow-hidden" : ""}`.trim()}
    >
      <View
        class="absolute left-0 right-0 top-0"
        onLayout={(e) => {
          if (e.bounds.size.height === untracked(natural)) return;
          slide();
          natural.set(e.bounds.size.height);
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

export function Arriving(props: { children?: JSX.Element }) {
  const motion = createMotion({ enter: { keyframes: { opacity: [0, 1] }, duration: REVEAL_MS, delay: 140, easing: "easeOut" } });
  return <View style={{ opacity: motion.opacity }}>{props.children}</View>;
}

const DOCK_SWITCH_LAYOUT = { type: "spring", springDamping: 0.92, duration: 240 } as const;

export function SmoothDockSwitch(props: {
  stateKey: string | boolean;
  class?: string;
  children?: JSX.Element;
}) {
  const motion = createMotion({ initial: { opacity: 1 } });
  let frame: ViewRef | undefined;
  let prevKey: string | boolean | undefined;
  effect(() => {
    const next = props.stateKey;
    if (prevKey === undefined) {
      prevKey = next;
      return;
    }
    if (next === prevKey) return;
    prevKey = next;
    untracked(() => {
      if (reduceMotion()) return;
      frame?.animateLayout(DOCK_SWITCH_LAYOUT);
      void motion.play({ keyframes: { opacity: [0.84, 1] }, duration: 180, easing: "easeOut" });
    });
  });
  return (
    <View
      ref={(ref) => {
        frame = ref ?? undefined;
      }}
      class={props.class}
      style={{ opacity: motion.opacity }}
    >
      {props.children}
    </View>
  );
}
