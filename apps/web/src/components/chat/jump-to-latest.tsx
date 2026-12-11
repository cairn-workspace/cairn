import { cn } from 'cn';
import { useEffect, useRef, useState } from 'react';
import { IconTooltip } from '../icon-tooltip.js';
import { Button } from '../ui/button.js';
import { useMessageScroller } from '../ui/message-scroller.js';

export const FOLLOW_THRESHOLD = 40;
export const JUMP_THRESHOLD = 120;

const JUMP_BTN_CLS =
  'panel-round-btn absolute bottom-3 inset-s-1/2 z-10 size-8 -translate-x-1/2 rounded-full border-0 bg-popover text-foreground shadow-(--shadow-popover) transition-none hover:bg-popover hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:opacity-0 data-[active=true]:opacity-100 rtl:translate-x-1/2';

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
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  const resolveViewport = () => {
    const root = anchorRef.current?.closest('[data-slot="message-scroller"]');
    return (root?.querySelector('[data-slot="message-scroller-viewport"]') ??
      null) as HTMLElement | null;
  };

  useEffect(() => {
    const viewport = resolveViewport();
    if (!viewport) return;
    const sync = () => {
      const dist = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      if (followingRef.current && dist > 2) scrollToEnd({ behavior: 'instant' });
      setActive(dist > threshold);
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
              // The jump is the user's own input, so it lands in the frame it is pressed (motion.md, C18).
              e.currentTarget.blur();
              setActive(false);
              followingRef.current = true;
              props.onClick?.(e);
              scrollToEnd({ behavior: 'instant' });
            }}
          />
        }
      >
        {children}
      </IconTooltip>
    </span>
  );
}
