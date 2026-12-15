import { type RefObject, useLayoutEffect, useRef } from 'react';

export interface FlipPoint {
  left: number;
  top: number;
}

export interface FlipDelta {
  dx: number;
  dy: number;
}

export interface MorphBox {
  width: number;
  height: number;
}

const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';
const FLIP_DURATION_MS = 240;
const STAGE_ENTER_MS = 200;
const TYPING_MORPH_MS = 240;
const TYPING_MORPH_GHOST_MS = 110;
const TYPING_MORPH_TEXT_MS = 180;
const TYPING_MORPH_TEXT_DELAY_MS = 35;

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function measureFlipDeltas(
  prev: ReadonlyMap<string, FlipPoint>,
  next: ReadonlyMap<string, FlipPoint>,
  thresholdPx = 1,
): Map<string, FlipDelta> {
  const deltas = new Map<string, FlipDelta>();
  for (const [key, nextBox] of next) {
    const prevBox = prev.get(key);
    if (prevBox === undefined) continue;
    const dx = prevBox.left - nextBox.left;
    const dy = prevBox.top - nextBox.top;
    if (Math.hypot(dx, dy) >= thresholdPx) {
      deltas.set(key, { dx, dy });
    }
  }
  return deltas;
}

export function computePillStretchTransform(
  fromLeft: number,
  toLeft: number,
  _fromWidth: number,
  toWidth: number,
): Keyframe[] {
  const travel = Math.abs(fromLeft - toLeft);
  const midStretchX = travel > 4 ? Math.min(1.14, 1 + travel / Math.max(toWidth * 3.5, 140)) : 1;
  const midSquashY = travel > 4 ? 0.88 : 1;
  return [
    { transform: 'scale(1, 1)' },
    { transform: `scaleX(${midStretchX}) scaleY(${midSquashY})` },
    { transform: 'scale(1, 1)' },
  ];
}

export function useStageEnterTransition(
  _stageRef: RefObject<HTMLElement | null>,
  _transitionKey: string,
): void {
  // Channel / project switches render anchored in-place without bouncing the conversation stage.
}

export function useListFlip(
  containerRef: RefObject<HTMLElement | null>,
  signature: string,
  resetKey?: string,
): void {
  const prevBoxes = useRef<Map<string, FlipPoint>>(new Map());
  const lastSignature = useRef<string | null>(null);
  const lastResetKey = useRef<string | undefined>(resetKey);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (root === null) return;
    const scopeChanged = lastResetKey.current !== resetKey;
    const isInitial = lastSignature.current === null;
    if (scopeChanged || isInitial) {
      prevBoxes.current = new Map();
      lastResetKey.current = resetKey;
      lastSignature.current = signature;
      if (prefersReducedMotion()) return;
      const frame = requestAnimationFrame(() => {
        const currentRoot = containerRef.current;
        if (currentRoot === null) return;
        const boxes = new Map<string, FlipPoint>();
        for (const el of currentRoot.querySelectorAll<HTMLElement>('[data-flip-id]')) {
          const id = el.dataset.flipId;
          if (id === undefined || id === '') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          boxes.set(id, { left: rect.left, top: rect.top });
        }
        prevBoxes.current = boxes;
      });
      return () => cancelAnimationFrame(frame);
    }
    if (lastSignature.current === signature) return;
    if (prefersReducedMotion()) {
      prevBoxes.current = new Map();
      lastSignature.current = signature;
      return;
    }
    const elements = new Map<string, HTMLElement>();
    const nextBoxes = new Map<string, FlipPoint>();
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip-id]')) {
      const id = el.dataset.flipId;
      if (id === undefined || id === '') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      elements.set(id, el);
      nextBoxes.set(id, { left: rect.left, top: rect.top });
    }
    const deltas = measureFlipDeltas(prevBoxes.current, nextBoxes);
    for (const [id, { dx, dy }] of deltas) {
      const el = elements.get(id);
      if (el === undefined || typeof el.animate !== 'function') continue;
      el.animate(
        [{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
        {
          duration: FLIP_DURATION_MS,
          easing: EASE_OUT_EXPO,
          fill: 'none',
        },
      );
    }
    prevBoxes.current = nextBoxes;
    lastSignature.current = signature;
    return undefined;
  }, [containerRef, signature, resetKey]);
}

export function useSidebarActiveFlip(
  _navRef: RefObject<HTMLElement | null>,
  _activeKey: string,
): void {
  // Sidebar item selection switches cleanly and immediately without ghost pill flashing.
}

export function computeTypingMorphClip(
  prev: MorphBox,
  next: MorphBox,
  radius = '18px',
): [string, string] {
  const insetRight = Math.max(0, Math.round(next.width - prev.width));
  const insetBottom = Math.max(0, Math.round(next.height - prev.height));
  return [
    `inset(0px ${insetRight}px ${insetBottom}px 0px round ${radius})`,
    `inset(0px 0px 0px 0px round ${radius})`,
  ];
}

export function animateTypingToReplyMorph(
  bubble: HTMLElement,
  prev: MorphBox,
  options?: { reducedMotion?: boolean },
): Animation | null {
  if ((options?.reducedMotion ?? prefersReducedMotion()) || typeof bubble.animate !== 'function') {
    return null;
  }
  const next = bubble.getBoundingClientRect();
  if (next.width <= 0 || next.height <= 0) {
    return null;
  }
  const radius =
    typeof getComputedStyle === 'function'
      ? getComputedStyle(bubble).borderTopLeftRadius || '18px'
      : '18px';
  const [fromClip, toClip] = computeTypingMorphClip(prev, next, radius);

  const children = bubble.children != null ? [...bubble.children] : [];
  for (const child of children) {
    if (child instanceof HTMLElement && typeof child.animate === 'function') {
      child.animate(
        [
          { opacity: 0, transform: 'translate3d(0, 4px, 0)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        {
          duration: TYPING_MORPH_TEXT_MS,
          delay: TYPING_MORPH_TEXT_DELAY_MS,
          easing: EASE_OUT_EXPO,
          fill: 'backwards',
        },
      );
    }
  }

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const ghost = document.createElement('span');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.dataset.slot = 'typing-morph-ghost';
    ghost.style.position = 'absolute';
    ghost.style.top = '0';
    ghost.style.left = '0';
    ghost.style.width = `${prev.width}px`;
    ghost.style.height = `${prev.height}px`;
    ghost.style.display = 'inline-flex';
    ghost.style.alignItems = 'center';
    ghost.style.justifyContent = 'center';
    ghost.style.gap = '4px';
    ghost.style.pointerEvents = 'none';
    ghost.style.zIndex = '1';
    for (let i = 0; i < 3; i += 1) {
      const dot = document.createElement('span');
      dot.style.width = '6px';
      dot.style.height = '6px';
      dot.style.borderRadius = '9999px';
      dot.style.background = 'var(--text-secondary)';
      ghost.append(dot);
    }
    bubble.append(ghost);
    if (typeof ghost.animate === 'function') {
      const ghostAnim = ghost.animate(
        [
          { opacity: 0.78, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.84)' },
        ],
        {
          duration: TYPING_MORPH_GHOST_MS,
          easing: 'ease-out',
          fill: 'forwards',
        },
      );
      const removeGhost = () => ghost.remove();
      ghostAnim.addEventListener('finish', removeGhost, { once: true });
      ghostAnim.addEventListener('cancel', removeGhost, { once: true });
    } else {
      ghost.remove();
    }
  }

  return bubble.animate([{ clipPath: fromClip }, { clipPath: toClip }], {
    duration: TYPING_MORPH_MS,
    easing: EASE_OUT_EXPO,
    fill: 'none',
  });
}

export function useTypingToReplyMorph(
  phase: 'typing' | 'reply' | 'other',
): RefObject<HTMLDivElement | null> {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const typingBoxRef = useRef<MorphBox | null>(null);

  useLayoutEffect(() => {
    if (phase === 'typing') {
      const dots = rowRef.current?.querySelector<HTMLElement>('[data-testid="typing-dots"]');
      const rect = dots?.getBoundingClientRect();
      if (rect !== undefined && rect.width > 0 && rect.height > 0) {
        typingBoxRef.current = { width: rect.width, height: rect.height };
      }
      return;
    }
    if (phase === 'reply' && typingBoxRef.current !== null) {
      const prev = typingBoxRef.current;
      typingBoxRef.current = null;
      const bubble =
        rowRef.current?.querySelector<HTMLElement>('[data-slot="message-bubble"]') ?? null;
      if (bubble === null) return;
      bubble.dataset.typingMorph = 'true';
      const anim = animateTypingToReplyMorph(bubble, prev);
      if (anim === null) {
        delete bubble.dataset.typingMorph;
      }
      return;
    }
    typingBoxRef.current = null;
  }, [phase]);

  return rowRef;
}
