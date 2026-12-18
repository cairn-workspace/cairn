import { useLayoutEffect, useRef } from 'react';
import { clearPinnedHighlightRanges, setPinnedHighlightRanges } from '../selection-highlight.js';

export function useQuoteMarks(ranges: readonly Range[]): void {
  const keyRef = useRef<symbol | null>(null);
  if (keyRef.current === null) keyRef.current = Symbol('quote-mark');

  useLayoutEffect(() => {
    const doc =
      ranges[0]?.startContainer.ownerDocument ??
      (typeof document === 'undefined' ? null : document);
    if (doc === null) return;
    const key = keyRef.current;
    if (key === null) return;
    if (ranges.length === 0) {
      clearPinnedHighlightRanges(doc, key);
      return;
    }
    setPinnedHighlightRanges(doc, key, ranges);
    return () => clearPinnedHighlightRanges(doc, key);
  }, [ranges]);
}
