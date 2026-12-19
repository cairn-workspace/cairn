import { cn } from 'cn';
import { CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleX } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from './badge.js';

const STATUS_TONE = {
  idle: {
    ink: 'text-content-secondary',
    tint: 'bg-tint-quiet',
    onTint: 'text-tint-quiet-ink',
    dot: 'bg-content-secondary',
  },
  running: {
    ink: 'text-running',
    tint: 'bg-tint-running',
    onTint: 'text-running',
    dot: 'bg-running',
  },
  confirm: {
    ink: 'text-(--waiting-ink)',
    tint: 'bg-tint-wait',
    onTint: 'text-tint-wait-ink',
    dot: 'bg-(--waiting-ink)',
  },
  done: {
    ink: 'text-content-secondary',
    tint: 'bg-tint-quiet',
    onTint: 'text-tint-quiet-ink',
    dot: 'bg-content-secondary',
  },
  failed: {
    ink: 'text-destructive',
    tint: 'bg-tint-fail',
    onTint: 'text-tint-fail-ink',
    dot: 'bg-destructive',
  },
} as const;

export type StatusTone = keyof typeof STATUS_TONE;

export function statusToneInk(tone: StatusTone, onTint = false): string {
  return onTint ? STATUS_TONE[tone].onTint : STATUS_TONE[tone].ink;
}

export function statusTonePill(tone: StatusTone): string {
  return `${STATUS_TONE[tone].tint} ${STATUS_TONE[tone].onTint}`;
}

const TONE_ICON = {
  idle: CircleDashed,
  running: CircleDot,
  confirm: CircleAlert,
  done: CircleCheck,
  failed: CircleX,
} as const;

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
          statusToneInk(tone),
          className,
        )}
      >
        <span
          aria-hidden="true"
          className={cn('size-1.5 shrink-0 rounded-full', STATUS_TONE[tone].dot)}
        />
        {children}
      </span>
    );
  }
  const Icon = TONE_ICON[tone];
  return (
    <Badge data-tone={tone} className={cn('gap-1', statusTonePill(tone), className)}>
      <Icon data-icon="inline-start" aria-hidden="true" />
      {children}
    </Badge>
  );
}
