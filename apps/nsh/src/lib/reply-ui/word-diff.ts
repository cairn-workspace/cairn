export interface DiffPiece {
  kind: "same" | "removed" | "added";
  text: string;
}

const MAX_WORDS = 800;
const wordsOf = (text: string) => text.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/gu) ?? [];

export function wordDiff(before: string, after: string): DiffPiece[] {
  const a = wordsOf(before);
  const b = wordsOf(after);
  if (a.length > MAX_WORDS || b.length > MAX_WORDS) return [{ kind: "removed", text: before }, { kind: "added", text: after }];
  const width = b.length + 1;
  const best = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      best[i * width + j] = a[i] === b[j] ? best[(i + 1) * width + j + 1]! + 1 : Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
  const pieces: DiffPiece[] = [];
  const add = (kind: DiffPiece["kind"], text: string) => {
    const last = pieces.at(-1);
    if (last?.kind === kind) last.text += text;
    else pieces.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      add("same", a[i]!);
      i += 1;
      j += 1;
    } else if (i < a.length && (j >= b.length || best[(i + 1) * width + j]! >= best[i * width + j + 1]!)) {
      add("removed", a[i]!);
      i += 1;
    } else {
      add("added", b[j]!);
      j += 1;
    }
  }
  return pieces;
}

export interface DiffWord extends DiffPiece {
  blank: boolean;
  first: boolean;
  last: boolean;
}

export const diffWords = (pieces: readonly DiffPiece[]): DiffWord[] =>
  pieces.flatMap(({ kind, text }) =>
    wordsOf(text).map((word, index, all) => ({
      kind,
      text: word,
      blank: !word.trim(),
      first: kind === "added" && index === 0,
      last: kind === "added" && index === all.length - 1,
    })),
  );
