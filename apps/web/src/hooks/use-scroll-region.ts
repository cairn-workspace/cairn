import { type RefObject, useEffect } from 'react';

/** Focus ring for a box `useScrollRegion` turns into a tab stop. */
export const SCROLL_REGION_FOCUS_CLS =
  'focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-(--focus-ring) focus-visible:-outline-offset-1 focus-visible:shadow-(--focus-glow-inset)';

export interface ScrollRegionElement {
  readonly isConnected: boolean;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  hasAttribute: (name: string) => boolean;
  getAttribute: (name: string) => string | null;
}

export interface ScrollRegionBatcher {
  schedule: (scroller: ScrollRegionElement, label: string) => void;
  unschedule: (scroller: ScrollRegionElement) => void;
  flush: () => void;
}

export function createScrollRegionBatcher(
  scheduleFrame: (cb: () => void) => number = (cb) => requestAnimationFrame(cb),
  cancelFrame: (id: number) => void = (id) => cancelAnimationFrame(id),
): ScrollRegionBatcher {
  const pending = new Map<ScrollRegionElement, string>();
  const overflowState = new WeakMap<ScrollRegionElement, boolean>();
  let frameId = 0;

  const flush = () => {
    frameId = 0;
    if (pending.size === 0) return;
    const entries = [...pending.entries()];
    pending.clear();

    const measured: Array<{ scroller: ScrollRegionElement; label: string; overflowing: boolean }> =
      [];
    for (const [scroller, label] of entries) {
      if (!scroller.isConnected) continue;
      measured.push({
        scroller,
        label,
        overflowing: scroller.scrollWidth > scroller.clientWidth,
      });
    }

    for (const { scroller, label, overflowing } of measured) {
      if (!scroller.isConnected) continue;
      const prev = overflowState.get(scroller);
      if (overflowing) {
        if (prev !== true) {
          scroller.setAttribute('tabindex', '0');
          scroller.setAttribute('role', 'region');
          scroller.setAttribute('aria-label', label);
          overflowState.set(scroller, true);
        } else if (scroller.getAttribute('aria-label') !== label) {
          scroller.setAttribute('aria-label', label);
        }
      } else if (prev !== false) {
        if (scroller.hasAttribute('tabindex')) scroller.removeAttribute('tabindex');
        if (scroller.hasAttribute('role')) scroller.removeAttribute('role');
        if (scroller.hasAttribute('aria-label')) scroller.removeAttribute('aria-label');
        overflowState.set(scroller, false);
      }
    }
  };

  return {
    schedule(scroller, label) {
      pending.set(scroller, label);
      if (frameId === 0) {
        frameId = scheduleFrame(flush);
      }
    },
    unschedule(scroller) {
      pending.delete(scroller);
      if (pending.size === 0 && frameId !== 0) {
        cancelFrame(frameId);
        frameId = 0;
      }
    },
    flush,
  };
}

const sharedBatcher = createScrollRegionBatcher();
const targetToScroller = new WeakMap<Element, HTMLElement>();
const activeLabels = new WeakMap<HTMLElement, string>();
let sharedObserver: ResizeObserver | null = null;

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null;
  if (sharedObserver === null) {
    sharedObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const scroller = targetToScroller.get(entry.target);
        if (scroller === undefined) continue;
        const label = activeLabels.get(scroller);
        if (label !== undefined) {
          sharedBatcher.schedule(scroller, label);
        }
      }
    });
  }
  return sharedObserver;
}

/**
 * A box that scrolls sideways is a labelled tab stop while its content overflows, so a keyboard can reach and scroll
 * it (WCAG 2.1.1, axe scrollable-region-focusable); once the content fits it is plain again (C46).
 */
export function useScrollRegion(
  ref: RefObject<HTMLElement | null>,
  label: string,
  enabled = true,
): void {
  useEffect(() => {
    const scroller = ref.current;
    if (!enabled || scroller === null) return;
    activeLabels.set(scroller, label);
    sharedBatcher.schedule(scroller, label);
    const observer = getSharedResizeObserver();
    if (observer === null) {
      return () => {
        activeLabels.delete(scroller);
        sharedBatcher.unschedule(scroller);
      };
    }
    const observed: Element[] = [scroller];
    for (const child of scroller.children) observed.push(child);
    for (const target of observed) {
      targetToScroller.set(target, scroller);
      observer.observe(target);
    }
    return () => {
      activeLabels.delete(scroller);
      sharedBatcher.unschedule(scroller);
      for (const target of observed) {
        if (typeof observer.unobserve === 'function') {
          observer.unobserve(target);
        }
        if (targetToScroller.get(target) === scroller) {
          targetToScroller.delete(target);
        }
      }
    };
  }, [ref, label, enabled]);
}
