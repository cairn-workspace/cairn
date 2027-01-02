import { createMotion, effect, type JSX, reduceMotion, signal, type StyleProp, untracked, View, type ViewRef, type ViewStyle } from "nsh";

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
  let shown: boolean | null = null;
  effect(() => {
    const open = props.open;
    if (open === shown) return;
    // It has no height yet when it is placed: an animation there would only carry what else changes in that commit.
    const placing = shown === null;
    shown = open;
    untracked(() => {
      if (!untracked(moving)) queueMicrotask(() => moving.set(true));
      if (!placing) slide();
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
          const height = e.bounds.size.height;
          if (height === untracked(natural)) return;
          const grow = () => {
            if (untracked(() => props.open)) slide();
            natural.set(height);
          };
          // The first measure is part of the commit that placed it, with whatever else changed there.
          if (untracked(natural) === 0) requestAnimationFrame(grow);
          else grow();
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
  style?: StyleProp<ViewStyle>;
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
      style={[{ opacity: motion.opacity }, props.style]}
    >
      {props.children}
    </View>
  );
}
