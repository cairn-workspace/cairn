const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const RECALL_SEGMENT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|\p{Extended_Pictographic}|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+/gu;

export function recallTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const norm = text.normalize('NFKC').toLowerCase();
  for (const match of norm.matchAll(RECALL_SEGMENT_RE)) {
    const segment = match[0];
    if (CJK_RE.test(segment)) {
      const chars = Array.from(segment);
      if (chars.length === 1) {
        const only = chars[0];
        if (only !== undefined) terms.add(only);
      } else {
        for (let i = 1; i < chars.length; i += 1) {
          terms.add(`${chars[i - 1]}${chars[i]}`);
        }
      }
      continue;
    }
    terms.add(segment);
  }
  return terms;
}
