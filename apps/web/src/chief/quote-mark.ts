import { useLayoutEffect, useRef, useState } from 'react';
import { type KeptRange, watchKeptRanges } from '../kept-range.js';
import { clearPinnedHighlightRanges, setPinnedHighlightRanges } from '../selection-highlight.js';

export function useQuoteMarks(marks: readonly KeptRange[]): number {
  const keyRef = useRef<symbol | null>(null);
  if (keyRef.current === null) keyRef.current = Symbol('quote-mark');
  const [moves, setMoves] = useState(0);

  useLayoutEffect(() => {
    const doc =
      marks[0]?.scope?.ownerDocument ?? (typeof document === 'undefined' ? null : document);
    if (doc === null) return;
    const key = keyRef.current;
    if (key === null) return;
    if (marks.length === 0) {
      clearPinnedHighlightRanges(doc, key);
      return;
    }
    const pin = () =>
      setPinnedHighlightRanges(
        doc,
        key,
        marks.flatMap((mark) => mark.current() ?? []),
      );
    pin();
    const stop = watchKeptRanges(marks, () => {
      pin();
      setMoves((count) => count + 1);
    });
    return () => {
      stop();
      clearPinnedHighlightRanges(doc, key);
    };
  }, [marks]);

  return moves;
}
