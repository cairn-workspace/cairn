import { type LayoutAnimationConfig, LayoutAnimation, reduceMotion } from "nsh";

export const PANEL_SLIDE_MS = 180;

const MOVES = {
  spring: {
    duration: 300,
    update: { type: "spring", springDamping: 0.96 },
    create: { type: "easeOut", property: "opacity", duration: 180 },
    delete: { type: "easeIn", property: "opacity", duration: 140 },
  },
  fold: {
    duration: 200,
    update: { type: "bezier", bezier: [0.16, 1, 0.3, 1] },
    create: { type: "easeOut", property: "opacity", duration: 100 },
    delete: { type: "easeOut", property: "opacity", duration: 90 },
  },
  dock: {
    duration: 320,
    update: { type: "bezier", bezier: [0.4, 0, 0.2, 1] },
    create: { type: "easeOut", property: "opacity", duration: 200, delay: 80 },
    delete: { type: "easeOut", property: "opacity", duration: 120 },
  },
  ease: {
    duration: 240,
    update: { type: "easeInEaseOut" },
    create: { type: "easeOut", property: "opacity", duration: 160 },
    delete: { type: "easeIn", property: "opacity", duration: 100 },
  },
  keyboard: {
    duration: 250,
    update: { type: "spring", springDamping: 0.96 },
    create: { type: "easeOut", property: "opacity", duration: 180 },
    delete: { type: "easeIn", property: "opacity", duration: 140 },
  },
} satisfies Record<string, LayoutAnimationConfig>;

export function animateLayout(move: keyof typeof MOVES = "spring", durationMs?: number) {
  if (!reduceMotion()) {
    const config = durationMs && durationMs > 0 ? { ...MOVES[move], duration: durationMs } : MOVES[move];
    LayoutAnimation.configureNext(config);
  }
}

export function animateStageTransition(kind: "expand" | "fade") {
  if (kind === "expand") animateLayout("fold", PANEL_SLIDE_MS);
  else animateLayout("ease", 180);
}
