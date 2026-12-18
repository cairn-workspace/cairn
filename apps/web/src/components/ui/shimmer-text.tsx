import { cn } from 'cn';
import type { ComponentProps } from 'react';

export function ShimmerText({
  active = true,
  className,
  children,
  ...props
}: Omit<ComponentProps<'span'>, 'children'> & { active?: boolean; children: string }) {
  return (
    <span className={cn(active && 'shimmer-text', className)} {...props}>
      {children}
      {active && (
        <span aria-hidden="true" className="shimmer-band" data-text={children}>
          <span className="shimmer-sweep" />
        </span>
      )}
    </span>
  );
}
