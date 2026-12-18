import {
  type PointerEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

export type PillZone = 'model' | 'meter';

export interface PillIndicatorState {
  left: number;
  right: number;
  top: number;
  width: number;
  height: number;
  visible: boolean;
  glide: boolean;
}

const INITIAL_INDICATOR: PillIndicatorState = {
  left: 0,
  right: 0,
  top: 0,
  width: 0,
  height: 0,
  visible: false,
  glide: false,
};

function zoneFromTarget(target: EventTarget | null): PillZone | null {
  if (!(target instanceof Element)) return null;
  const zone = target.closest<HTMLElement>('[data-pill-zone]')?.dataset.pillZone;
  return zone === 'model' || zone === 'meter' ? zone : null;
}

function measureZone(
  track: HTMLDivElement | null,
  zone: PillZone | null,
): { left: number; right: number; top: number; width: number; height: number } | null {
  if (track === null || zone === null) return null;
  const el = track.querySelector<HTMLElement>(`[data-pill-zone="${zone}"]`);
  if (el === null) return null;
  const trackRect = track.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  if (elRect.width === 0 || elRect.height === 0) return null;
  return {
    left: Math.max(0, elRect.left - trackRect.left),
    right: Math.max(0, trackRect.right - elRect.right),
    top: Math.max(0, elRect.top - trackRect.top),
    width: elRect.width,
    height: elRect.height,
  };
}

export function usePillHoverGlide(
  openZone: PillZone | null,
  active = true,
): {
  trackRef: RefObject<HTMLDivElement | null>;
  indicator: PillIndicatorState;
  engaged: boolean;
  isOpen: boolean;
  bind: {
    onPointerOver: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerLeave: () => void;
  };
} {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [hoveredZone, setHoveredZone] = useState<PillZone | null>(null);
  const [indicator, setIndicator] = useState<PillIndicatorState>(INITIAL_INDICATOR);
  const prevZoneRef = useRef<PillZone | null>(null);
  const wasVisibleRef = useRef(false);

  const activeZone = active ? (openZone ?? hoveredZone) : null;

  const updateZone = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    const zone = zoneFromTarget(event.target);
    if (zone !== null) {
      setHoveredZone((prev) => (prev === zone ? prev : zone));
    }
  }, []);

  const clearZone = useCallback(() => {
    setHoveredZone(null);
  }, []);

  useLayoutEffect(() => {
    if (!active) setHoveredZone(null);
  }, [active]);

  useLayoutEffect(() => {
    if (activeZone === null) {
      prevZoneRef.current = null;
      wasVisibleRef.current = false;
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const rect = measureZone(trackRef.current, activeZone);
    if (rect === null) {
      prevZoneRef.current = null;
      wasVisibleRef.current = false;
      setHoveredZone((prev) => (prev === activeZone ? null : prev));
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const glide =
      wasVisibleRef.current && prevZoneRef.current !== null && prevZoneRef.current !== activeZone;
    prevZoneRef.current = activeZone;
    wasVisibleRef.current = true;
    setIndicator({ ...rect, visible: true, glide });
  }, [activeZone]);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!active || track === null || activeZone === null || typeof ResizeObserver === 'undefined') {
      return;
    }
    const syncRect = () => {
      const rect = measureZone(track, activeZone);
      if (rect === null) {
        prevZoneRef.current = null;
        wasVisibleRef.current = false;
        setHoveredZone(null);
        setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      setIndicator((prev) =>
        prev.visible &&
        Math.abs(prev.left - rect.left) < 0.05 &&
        Math.abs(prev.right - rect.right) < 0.05 &&
        Math.abs(prev.top - rect.top) < 0.05 &&
        Math.abs(prev.width - rect.width) < 0.05 &&
        Math.abs(prev.height - rect.height) < 0.05
          ? prev
          : { ...rect, visible: true, glide: false },
      );
    };
    const observer = new ResizeObserver(syncRect);
    observer.observe(track);
    for (const el of track.querySelectorAll<HTMLElement>('[data-pill-zone]')) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [active, activeZone]);

  return {
    trackRef,
    indicator,
    engaged: activeZone !== null,
    isOpen: active && openZone !== null,
    bind: {
      onPointerOver: updateZone,
      onPointerMove: updateZone,
      onPointerLeave: clearZone,
    },
  };
}
