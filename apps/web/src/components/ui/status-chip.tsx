import { cn } from 'cn';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  ListChecks,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from './badge.js';

const TONE_SKIN = {
  idle: 'bg-tint-quiet text-tint-quiet-ink',
  plan: 'bg-tint-working text-tint-working-ink',
  running: 'bg-tint-running text-running',
  confirm: 'bg-tint-wait text-tint-wait-ink',
  done: 'bg-tint-quiet text-tint-quiet-ink',
  failed: 'bg-tint-fail text-tint-fail-ink',
} as const;

const TONE_DOT = {
  idle: 'bg-content-secondary',
  plan: 'bg-tint-working-ink',
  running: 'bg-running',
  confirm: 'bg-(--waiting-ink)',
  done: 'bg-content-secondary',
  failed: 'bg-destructive',
} as const;

const TONE_INLINE_TEXT = {
  idle: 'text-content-secondary',
  plan: 'text-tint-working-ink',
  running: 'text-running',
  confirm: 'text-(--waiting-ink)',
  done: 'text-content-secondary',
  failed: 'text-destructive',
} as const;

const TONE_ICON = {
  idle: CircleDashed,
  plan: ListChecks,
  running: CircleDot,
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
