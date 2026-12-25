const CJK = /[\u2e80-\u9fff\uff00-\uffef]/g;
const LONGEST_SLIDING_EM = 50;
const POINTS_PER_SECOND = 80;

export const SLIDE_REST_MS = 900;

export const slideMs = (points: number) => (points / POINTS_PER_SECOND) * 1000;

export function emsOf(text: string): number {
  const wide = text.match(CJK)?.length ?? 0;
  return wide + (text.length - wide) * 0.5;
}

export const slidesWhenLong = (text: string) => emsOf(text) <= LONGEST_SLIDING_EM;
