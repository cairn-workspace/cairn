import { type LayoutAnimationConfig, LayoutAnimation, reduceMotion } from "nsh";

const MOVES = {
  spring: {
    duration: 300,
    update: { type: "spring", springDamping: 0.96 },
    create: { type: "easeOut", property: "opacity", duration: 180 },
    delete: { type: "easeIn", property: "opacity", duration: 140 },
  },
  ease: {
    duration: 240,
    update: { type: "easeInEaseOut" },
    create: { type: "easeOut", property: "opacity", duration: 160 },
    delete: { type: "easeIn", property: "opacity", duration: 100 },
  },
} satisfies Record<string, LayoutAnimationConfig>;

export function animateLayout(move: keyof typeof MOVES = "spring") {
  if (!reduceMotion()) LayoutAnimation.configureNext(MOVES[move]);
}
