import { createMotion, Easing, type JSX, untracked, View } from "nsh";

export const APPEAR_MS = 300;

export function Appear(props: { fresh: boolean; class?: string; children?: JSX.Element }) {
  const fresh = untracked(() => props.fresh);
  const motion = createMotion({ initial: { opacity: fresh ? 0 : 1 } });
  if (fresh) void motion.play({ keyframes: { opacity: [0, 1] }, duration: APPEAR_MS, easing: Easing.ease });
  return <View class={props.class} style={{ opacity: motion.opacity }}>{props.children}</View>;
}
