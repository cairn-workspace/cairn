import { type RefObject, useLayoutEffect } from 'react';

/** Focus ring for a box `useScrollRegion` turns into a tab stop. */
export const SCROLL_REGION_FOCUS_CLS =
  'focus-visible:outline-2 focus-visible:outline-(--focus-ring) focus-visible:outline-offset-0';

/**
 * A box that scrolls sideways is a labelled tab stop while its content overflows, so a keyboard can reach and scroll
 * it (WCAG 2.1.1, axe scrollable-region-focusable); once the content fits it is plain again (C46).
 */
export function useScrollRegion(
  ref: RefObject<HTMLElement | null>,
  label: string,
  enabled = true,
): void {
  useLayoutEffect(() => {
    const scroller = ref.current;
    if (!enabled || scroller === null) return;
    const sync = () => {
      if (scroller.scrollWidth > scroller.clientWidth) {
        scroller.setAttribute('tabindex', '0');
        scroller.setAttribute('role', 'region');
        scroller.setAttribute('aria-label', label);
      } else {
        scroller.removeAttribute('tabindex');
        scroller.removeAttribute('role');
        scroller.removeAttribute('aria-label');
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    });
    observer.observe(scroller);
    for (const child of scroller.children) observer.observe(child);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [ref, label, enabled]);
}
