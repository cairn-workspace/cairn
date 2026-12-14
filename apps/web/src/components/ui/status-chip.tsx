import { cn } from 'cn';
import { CircleAlert, CircleCheck, CircleDashed, CircleX, ListChecks } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from './badge.js';

const TONE_SKIN = {
  idle: 'bg-secondary text-content-secondary',
  plan: 'bg-secondary text-content-secondary',
  confirm: 'bg-secondary text-(--waiting-ink)',
  done: 'bg-secondary text-content-secondary',
  failed: 'bg-secondary text-destructive',
} as const;

const TONE_DOT = {
  idle: 'bg-content-secondary',
  plan: 'bg-content-secondary',
  confirm: 'bg-(--waiting-ink)',
  done: 'bg-(--diff-add-fg)',
  failed: 'bg-destructive',
} as const;

const TONE_INLINE_TEXT = {
  idle: 'text-content-secondary',
  plan: 'text-content-secondary',
  confirm: 'text-(--waiting-ink)',
  done: 'text-content-secondary',
  failed: 'text-destructive',
} as const;

const TONE_ICON = {
  idle: CircleDashed,
  plan: ListChecks,
  confirm: CircleAlert,
  done: CircleCheck,
  failed: CircleX,
} as const;

export type StatusTone = keyof typeof TONE_SKIN;

export interface StatusChipProps {
  tone: StatusTone;
  variant?: 'pill' | 'inline';
  className?: string;
  children: ReactNode;
}

export function StatusChip({ tone, variant = 'pill', className, children }: StatusChipProps) {
  if (variant === 'inline') {
    return (
      <span
        data-tone={tone}
        className={cn(
          'inline-flex h-5 shrink-0 items-center gap-1.5 text-caption font-medium whitespace-nowrap tabular-nums',
          TONE_INLINE_TEXT[tone],
          className,
        )}
      >
        <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', TONE_DOT[tone])} />
        {children}
      </span>
    );
  }
  const Icon = TONE_ICON[tone];
  return (
    <Badge data-tone={tone} className={cn('gap-1', TONE_SKIN[tone], className)}>
      <Icon data-icon="inline-start" aria-hidden="true" />
      {children}
    </Badge>
  );
}
