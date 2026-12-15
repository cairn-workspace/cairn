import { type RefObject, useEffect } from 'react';

export type ScrollFadeOrientation = 'vertical' | 'horizontal' | 'both';

export type UseScrollFadeOptions = {
  orientation?: ScrollFadeOrientation;
  fadeSize?: number;
  enabled?: boolean;
};

type FadeSide = 'top' | 'bottom' | 'left' | 'right';

export type ScrollFadeTarget = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  style: {
    setProperty: (property: string, value: string) => void;
  };
};

export type ComputedStyleReader = (el: ScrollFadeTarget) => {
  getPropertyValue: (property: string) => string;
};

export type ScrollFadeSyncOptions = {
  orientation?: ScrollFadeOrientation;
  fadeSize?: number;
  getComputedStyleFn?: ComputedStyleReader;
};

export type ScrollFadeSyncController = {
  sync: () => void;
  resetCache: () => void;
};

function readFadeSizes(
  el: ScrollFadeTarget,
  override?: number,
  getComputedStyleFn?: ComputedStyleReader,
): Record<FadeSide, number> {
  if (override != null) {
    return { top: override, bottom: override, left: override, right: override };
  }
  const style = getComputedStyleFn ? getComputedStyleFn(el) : getComputedStyle(el as HTMLElement);
  const sharedRaw = Number.parseFloat(style.getPropertyValue('--scroll-fade-size').trim());
  const shared = Number.isFinite(sharedRaw) && sharedRaw > 0 ? sharedRaw : 28;
  const sideSize = (side: FadeSide): number => {
    const specific = Number.parseFloat(style.getPropertyValue(`--scroll-fade-size-${side}`).trim());
    return Number.isFinite(specific) && specific > 0 ? specific : shared;
  };
  return {
    top: sideSize('top'),
    bottom: sideSize('bottom'),
    left: sideSize('left'),
    right: sideSize('right'),
  };
}

export function createScrollFadeSync(
  el: ScrollFadeTarget,
  options: ScrollFadeSyncOptions = {},
): ScrollFadeSyncController {
  const orientation = options.orientation ?? 'vertical';
  const fadeSize = options.fadeSize;
  const getComputedStyleFn = options.getComputedStyleFn;
  let cachedSizes: Record<FadeSide, number> | null = null;
  const lastWritten: Partial<Record<FadeSide, string>> = {};

  const setIfChanged = (side: FadeSide, value: string): void => {
    if (lastWritten[side] === value) return;
    lastWritten[side] = value;
    el.style.setProperty(`--scroll-fade-${side}`, value);
  };

  const sync = (): void => {
    if (cachedSizes === null) {
      cachedSizes = readFadeSizes(el, fadeSize, getComputedStyleFn);
    }
    if (orientation === 'vertical' || orientation === 'both') {
      const { scrollTop, scrollHeight, clientHeight } = el;
      const atTop = scrollTop <= 2;
      const atBottom = scrollTop + clientHeight >= scrollHeight - 2;
      setIfChanged('top', atTop ? '0px' : `${cachedSizes.top}px`);
      setIfChanged('bottom', atBottom ? '0px' : `${cachedSizes.bottom}px`);
    }
    if (orientation === 'horizontal' || orientation === 'both') {
      const { scrollLeft, scrollWidth, clientWidth } = el;
      const atLeft = scrollLeft <= 2;
      const atRight = scrollLeft + clientWidth >= scrollWidth - 2;
      setIfChanged('left', atLeft ? '0px' : `${cachedSizes.left}px`);
      setIfChanged('right', atRight ? '0px' : `${cachedSizes.right}px`);
    }
  };

  return {
    sync,
    resetCache: () => {
      cachedSizes = null;
    },
  };
}

function clearFadeVars(el: HTMLElement): void {
  el.style.removeProperty('--scroll-fade-top');
  el.style.removeProperty('--scroll-fade-bottom');
  el.style.removeProperty('--scroll-fade-left');
  el.style.removeProperty('--scroll-fade-right');
}

export function scrollFadeClassName(orientation: ScrollFadeOrientation = 'vertical'): string {
  if (orientation === 'horizontal') return 'scroll-fade-h';
  if (orientation === 'both') return 'scroll-fade-both';
  return 'scroll-fade';
}

export function useScrollFade(
  ref: RefObject<HTMLElement | null>,
  options: UseScrollFadeOptions = {},
): void {
  const orientation = options.orientation ?? 'vertical';
  const fadeSize = options.fadeSize;
  const enabled = options.enabled ?? true;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!enabled) {
      clearFadeVars(el);
      return;
    }
    const controller = createScrollFadeSync(el, { orientation, fadeSize });
    controller.sync();
    let frame = 0;
    const scheduleSync = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        controller.sync();
      });
    };
    el.addEventListener('scroll', scheduleSync, { passive: true });
    const ro = new ResizeObserver(scheduleSync);
    const observeBox = () => {
      ro.disconnect();
      ro.observe(el, { box: 'border-box' });
      for (const child of el.children) ro.observe(child, { box: 'border-box' });
    };
    observeBox();
    const mo = new MutationObserver((records) => {
      if (records.some((record) => record.target === el)) observeBox();
      scheduleSync();
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      el.removeEventListener('scroll', scheduleSync);
      ro.disconnect();
      mo.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      clearFadeVars(el);
    };
  }, [ref, enabled, orientation, fadeSize]);
}
