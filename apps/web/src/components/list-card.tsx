import { cn } from 'cn';
import type { ReactNode } from 'react';

export function ListCard({
  className,
  outlined = false,
  children,
}: {
  className?: string;
  outlined?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="list-card"
      data-outlined={outlined || undefined}
      className={cn(
        'flex flex-col divide-y divide-border-subtle overflow-hidden rounded-(--radius-card)',
        outlined ? 'bg-background shadow-(--e1-lift) dark:bg-card' : 'bg-card shadow-(--e1)',
        className,
      )}
    >
      {children}
    </div>
  );
}

export interface ListRowProps {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}

export function ListRow({ icon, title, subtitle, trailing, className }: ListRowProps) {
  return (
    <div
      data-slot="list-row"
      className={cn('flex items-center gap-3 px-3.5 py-3 text-ui', className)}
    >
      {icon != null && <span className="flex-none text-content-secondary">{icon}</span>}
      <div className="min-w-0 flex-1">
        <span className="block truncate font-medium text-foreground">{title}</span>
        {subtitle != null && (
          <small className="block truncate text-ui text-content-secondary">{subtitle}</small>
        )}
      </div>
      {trailing != null && (
        <span className="flex-none text-ui whitespace-nowrap text-content-secondary">
          {trailing}
        </span>
      )}
    </div>
  );
}
