const LINE_UNITS = 44;
const FADE_UNITS = 6;
const LEAD_UNITS = 4;
const WIDE = /[\u1100-\u115f\u2e80-\uffdc]/;

const units = (letter: string) => (WIDE.test(letter) ? 2 : 1);

export function captionLine(sentence: string, part: number | null): { gone: string; going: string; now: string } {
  const letters = [...sentence];
  const total = letters.reduce((sum, letter) => sum + units(letter), 0);
  if (part === null && total <= LINE_UNITS) return { gone: "", going: "", now: sentence };
  const until = Math.min(total, Math.round((part ?? 0) * total) + LEAD_UNITS);
  const from = Math.max(0, until - LINE_UNITS);
  const line = { gone: "", going: "", now: "" };
  let at = 0;
  for (const letter of letters) {
    if (at >= until) break;
    const fresh = from === 0 ? Infinity : at - from;
    if (fresh >= 0) line[fresh < FADE_UNITS ? "gone" : fresh < 2 * FADE_UNITS ? "going" : "now"] += letter;
    at += units(letter);
  }
  return line;
}
