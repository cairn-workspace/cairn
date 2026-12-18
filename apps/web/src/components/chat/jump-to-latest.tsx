import { cn } from 'cn';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createBottomSnapController, isVirtuosoScrollPinned } from '../../oar/virtuoso-stream.js';
import { IconTooltip } from '../icon-tooltip.js';
import { Button } from '../ui/button.js';
import { useMessageScroller } from '../ui/message-scroller.js';

export const FOLLOW_THRESHOLD = 40;
export const JUMP_THRESHOLD = 120;

type ReaderFollow = { readerLeft: boolean; setReaderLeft: (left: boolean) => void };

export const ReaderFollowContext = createContext<ReaderFollow>({
  readerLeft: false,
  setReaderLeft: () => {},
});

const UP_KEYS = new Set(['PageUp', 'Home']);
const DOWN_KEYS = new Set(['ArrowDown', 'PageDown', 'End', ' ']);
const DISCLOSURE = '[aria-expanded]:not([aria-haspopup])';
const SETTLED_FRAMES = 3;
const MAX_SETTLE_FRAMES = 120;

const gapOf = (node: HTMLElement) => node.scrollHeight - node.scrollTop - node.clientHeight;

export function whenHeightSettles(node: { scrollHeight: number }, then: () => void) {
  const from = node.scrollHeight;
  let last = -1;
  let still = 0;
  let moved = false;
  let frames = 0;
  const tick = () => {
    const height = node.scrollHeight;
    moved ||= height !== from;
    still = moved && height === last ? still + 1 : 0;
    last = height;
    frames += 1;
    if ((moved && still >= SETTLED_FRAMES) || frames >= MAX_SETTLE_FRAMES) then();
    else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export function useReaderFollow() {
  const { setReaderLeft } = useContext(ReaderFollowContext);
  const returningRef = useRef(false);
  const touchYRef = useRef(0);
  const lastScrollTopRef = useRef<number | null>(null);
  return useMemo(() => {
    const scrollUp = (node: HTMLDivElement, by: number) => {
      if (node.scrollTop <= 0 || gapOf(node) + by <= FOLLOW_THRESHOLD) return;
      returningRef.current = false;
      flushSync(() => setReaderLeft(true));
    };
    const scrollDown = () => {
      returningRef.current = true;
    };
    return {
      follow: () => {
        returningRef.current = false;
        setReaderLeft(false);
      },
      viewportProps: {
        onWheel: (event: React.WheelEvent<HTMLDivElement>) => {
          if (event.deltaY > 0) scrollDown();
          else if (event.deltaY < 0)
            scrollUp(
              event.currentTarget,
              event.deltaMode === 0 ? -event.deltaY : Number.POSITIVE_INFINITY,
            );
        },
        onTouchStartCapture: (event: React.TouchEvent<HTMLDivElement>) => {
          touchYRef.current = event.touches[0]?.clientY ?? 0;
        },
        onTouchMove: (event: React.TouchEvent<HTMLDivElement>) => {
          const dragged = (event.touches[0]?.clientY ?? touchYRef.current) - touchYRef.current;
          if (dragged > 0) scrollUp(event.currentTarget, dragged);
          else if (dragged < 0) scrollDown();
        },
        onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
          if (UP_KEYS.has(event.key)) scrollUp(event.currentTarget, Number.POSITIVE_INFINITY);
          else if (DOWN_KEYS.has(event.key)) scrollDown();
        },
        onPointerDown: scrollDown,
        onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
          const disclosure =
            event.target instanceof Element ? event.target.closest(DISCLOSURE) : null;
          if (disclosure === null) return;
          const node = event.currentTarget;
          returningRef.current = false;
          flushSync(() => setReaderLeft(true));
          if (disclosure.getAttribute('aria-expanded') !== 'true') return;
          whenHeightSettles(node, () => {
            if (gapOf(node) <= FOLLOW_THRESHOLD) setReaderLeft(false);
          });
        },
        onScroll: (event: React.UIEvent<HTMLDivElement>) => {
          const node = event.currentTarget;
          const prevTop = lastScrollTopRef.current;
          lastScrollTopRef.current = node.scrollTop;
          if (returningRef.current) {
            if (gapOf(node) <= FOLLOW_THRESHOLD) {
              returningRef.current = false;
              setReaderLeft(false);
            }
            return;
          }
          if (
            prevTop !== null &&
            node.scrollTop < prevTop - 20 &&
            gapOf(node) > FOLLOW_THRESHOLD &&
            !isVirtuosoScrollPinned(node)
          ) {
            setReaderLeft(true);
          }
        },
      },
    };
  }, [setReaderLeft]);
}

const JUMP_BTN_CLS =
  'panel-round-btn absolute bottom-3 inset-s-1/2 z-10 size-8 -translate-x-1/2 rounded-full border-0 bg-popover text-foreground shadow-(--popover-edge) transition-none hover:bg-popover hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:opacity-0 data-[active=true]:opacity-100 rtl:translate-x-1/2';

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
  const { readerLeft, setReaderLeft } = useContext(ReaderFollowContext);
  const [active, setActive] = useState(false);
  const followingRef = useRef(false);
  const snapperRef = useRef(createBottomSnapController());
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (readerLeft) {
      followingRef.current = false;
      snapperRef.current.reset();
    }
  }, [readerLeft]);

  useEffect(() => {
    const root = anchorRef.current?.closest('[data-slot="message-scroller"]');
    const viewport = (root?.querySelector('[data-slot="message-scroller-viewport"]') ??
      null) as HTMLElement | null;
    if (!viewport) return;
    const sync = () => {
      if (followingRef.current) {
        snapperRef.current.snap(viewport);
      }
      setActive(gapOf(viewport) > threshold);
    };
    let frame = 0;
    const scheduleSync = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) followingRef.current = false;
    };
    const stopFollowing = () => {
      followingRef.current = false;
    };
    sync();
    viewport.addEventListener('wheel', onWheel, { passive: true });
    for (const type of ['touchmove', 'keydown', 'pointerdown'] as const) {
      viewport.addEventListener(type, stopFollowing, { passive: true });
    }
    viewport.addEventListener('scroll', scheduleSync, { passive: true });
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(viewport);
    for (const child of viewport.children) ro.observe(child);
    return () => {
      stopFollowing();
      snapperRef.current.reset();
      viewport.removeEventListener('wheel', onWheel);
      for (const type of ['touchmove', 'keydown', 'pointerdown'] as const) {
        viewport.removeEventListener(type, stopFollowing);
      }
      viewport.removeEventListener('scroll', scheduleSync);
      ro.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [threshold]);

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
              followingRef.current = true;
              snapperRef.current.reset();
              const root = anchorRef.current?.closest('[data-slot="message-scroller"]');
              const viewport = root?.querySelector('[data-slot="message-scroller-viewport"]');
              setReaderLeft(false);
              props.onClick?.(e);
              scrollToEnd({ behavior: 'instant' });
              if (viewport instanceof HTMLElement) {
                snapperRef.current.snap(viewport);
              }
            }}
          />
        }
      >
        {children}
      </IconTooltip>
    </span>
  );
}
