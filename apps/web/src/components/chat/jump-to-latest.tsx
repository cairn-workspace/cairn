import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import { IconTooltip } from '../icon-tooltip.js';
import { Button } from '../ui/button.js';
import { useMessageScroller } from '../ui/message-scroller.js';

export const FOLLOW_THRESHOLD = 40;
export const JUMP_THRESHOLD = 120;

const JUMP_MS = 250;
const JUMP_EASE = [0.22, 1, 0.36, 1] as const;
const JUMP_SCREENS = 3;

export function easeAt(curve: readonly [number, number, number, number], t: number): number {
  const [x1, y1, x2, y2] = curve;
  const at = (a: number, b: number, s: number) =>
    3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  let low = 0;
  let high = 1;
  let s = t;
  for (let i = 0; i < 24; i += 1) {
    s = (low + high) / 2;
    if (at(x1, x2, s) < t) low = s;
    else high = s;
  }
  return at(y1, y2, s);
}

const JUMP_BTN_CLS =
  'panel-round-btn absolute bottom-3 inset-s-1/2 z-10 size-8 -translate-x-1/2 rounded-full border border-(--chrome-pill-border) bg-(--chrome-pill-fill) text-foreground shadow-(--shadow-jump) transition-[opacity,transform,background-color] duration-(--dur-fast) ease-(--ease-out-expo) hover:bg-(--chrome-pill-fill) hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:translate-y-2 data-[active=false]:scale-95 data-[active=false]:opacity-0 data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100 motion-reduce:transition-none rtl:translate-x-1/2';

export function JumpToLatestButton({
  label,
  threshold = JUMP_THRESHOLD,
  className,
  children,
  variant = 'secondary',
  size = 'icon-sm',
  ...props
}: {
  threshold?: number;
  className?: string;
  children?: React.ReactNode;
  variant?: React.ComponentProps<typeof Button>['variant'];
  size?: React.ComponentProps<typeof Button>['size'];
  label: string;
} & Omit<React.ComponentProps<'button'>, 'children' | 'className'>) {
  const { scrollToEnd } = useMessageScroller();
  const [active, setActive] = useState(false);
  const followingRef = useRef(false);
  const glideFrameRef = useRef(0);
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  const resolveViewport = () => {
    const root = anchorRef.current?.closest('[data-slot="message-scroller"]');
    return (root?.querySelector('[data-slot="message-scroller-viewport"]') ??
      null) as HTMLElement | null;
  };

  const stopGlide = () => {
    if (glideFrameRef.current !== 0) {
      cancelAnimationFrame(glideFrameRef.current);
      glideFrameRef.current = 0;
    }
  };

  useEffect(() => {
    const viewport = resolveViewport();
    if (!viewport) return;
    const sync = () => {
      const dist = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      if (glideFrameRef.current === 0 && followingRef.current && dist > 2) {
        scrollToEnd({ behavior: 'instant' });
      }
      if (glideFrameRef.current === 0) {
        setActive(dist > threshold);
      }
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        stopGlide();
        followingRef.current = false;
      }
    };
    const stopFollowing = () => {
      stopGlide();
      followingRef.current = false;
    };
    sync();
    viewport.addEventListener('wheel', onWheel, { passive: true });
    for (const type of ['touchmove', 'keydown', 'pointerdown'] as const) {
      viewport.addEventListener(type, stopFollowing, { passive: true });
    }
    viewport.addEventListener('scroll', sync, { passive: true });
    const ro = new ResizeObserver(sync);
    ro.observe(viewport);
    for (const child of viewport.children) ro.observe(child);
    const mo = new MutationObserver(sync);
    mo.observe(viewport, { childList: true, subtree: true, characterData: true });
    return () => {
      stopFollowing();
      viewport.removeEventListener('wheel', onWheel);
      for (const type of ['touchmove', 'keydown', 'pointerdown'] as const) {
        viewport.removeEventListener(type, stopFollowing);
      }
      viewport.removeEventListener('scroll', sync);
      ro.disconnect();
      mo.disconnect();
    };
  }, [scrollToEnd, threshold]);

  return (
    <span ref={anchorRef} className="contents">
      <IconTooltip
        label={label}
        trigger={
          <Button
            type="button"
            variant={variant}
            size={size}
            data-slot="message-scroller-jump"
            data-testid="jump-to-latest"
            data-active={active ? 'true' : 'false'}
            data-direction="end"
            aria-hidden={!active}
            tabIndex={active ? 0 : -1}
            className={cn(JUMP_BTN_CLS, className)}
            {...props}
            onClick={(e) => {
              e.currentTarget.blur();
              setActive(false);
              stopGlide();
              const finishFollow = () => {
                followingRef.current = true;
                props.onClick?.(e);
              };
              const viewport = resolveViewport();
              const reduced =
                typeof window !== 'undefined' &&
                window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
              if (!viewport || reduced) {
                finishFollow();
                scrollToEnd({ behavior: 'instant' });
                return;
              }
              followingRef.current = false;
              glideFrameRef.current = requestAnimationFrame((began) => {
                const end = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight);
                const far = viewport.clientHeight * JUMP_SCREENS;
                if (end() - viewport.scrollTop > far) {
                  viewport.scrollTop = end() - far;
                }
                const from = viewport.scrollTop;
                const step = (now: number) => {
                  const progress = Math.min(1, Math.max(0, (now - began) / JUMP_MS));
                  viewport.scrollTop =
                    progress < 1 ? from + (end() - from) * easeAt(JUMP_EASE, progress) : end();
                  if (progress < 1) {
                    glideFrameRef.current = requestAnimationFrame(step);
                  } else {
                    glideFrameRef.current = 0;
                    finishFollow();
                  }
                };
                step(began);
              });
            }}
          />
        }
      >
        {children}
      </IconTooltip>
    </span>
  );
}
