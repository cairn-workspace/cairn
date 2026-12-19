import { cn } from 'cn';
import { type ReactNode, useLayoutEffect, useRef } from 'react';

export function FileCoveredLayer({ covered, children }: { covered: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const shownWidthRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null || covered) return;
    const keepWidth = () => {
      shownWidthRef.current = node.getBoundingClientRect().width;
    };
    keepWidth();
    const observer = new ResizeObserver(keepWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, [covered]);
  const frozenWidth = covered ? shownWidthRef.current : null;
  return (
    <div
      ref={ref}
      data-covered={covered || undefined}
      inert={covered || undefined}
      aria-hidden={covered || undefined}
      style={frozenWidth === null ? undefined : { width: frozenWidth }}
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col',
        covered && 'pointer-events-none invisible absolute inset-y-0 right-0',
      )}
    >
      {children}
    </div>
  );
}
