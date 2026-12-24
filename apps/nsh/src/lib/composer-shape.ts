export type ComposerShape = "pill" | "box";

export interface Overflow {
  units: number;
  slot: number;
}

export const PILL_TEXT_MIN_PX = 300;
const SLACK_UNITS = 2;
const FULL_WIDTH = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/;
const LIST = /^\s*(?:[-*+]|\d+[.)])\s/;

export function textUnits(text: string): number {
  let units = 0;
  for (const char of text) units += FULL_WIDTH.test(char) ? 2 : 1;
  return units;
}

export function composerShape(now: { text: string; slot: number; crowded: boolean; overflow: Overflow | null }): ComposerShape {
  if (now.crowded || now.slot < PILL_TEXT_MIN_PX) return "box";
  if (now.text.includes("\n") || LIST.test(now.text)) return "box";
  if (!now.overflow || now.text === "") return "pill";
  const fits = (now.overflow.units * now.slot) / now.overflow.slot - SLACK_UNITS;
  return textUnits(now.text) < fits ? "pill" : "box";
}
