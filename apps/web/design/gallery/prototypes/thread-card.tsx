import { cn } from 'cn';
import type { ReactNode } from 'react';
import type { StoneTone } from '../../../src/components/tone.js';
import { ToneGlyph } from '../../../src/components/tone-glyph.js';
import { Button } from '../../../src/components/ui/button.js';

export interface ThreadCardProps {
  title: string;
  tone: StoneTone;
  stateLabel: string;
  reason: ReactNode;
  primaryLabel?: string;
  onPrimary?: () => void;
  viewLabel?: string;
  onView?: () => void;
  footer?: ReactNode;
  compact?: boolean;
  className?: string;
}

export function ThreadCard({
  title,
  tone,
  stateLabel,
  reason,
  primaryLabel,
  onPrimary,
  viewLabel = 'View thread',
  onView,
  footer,
  compact = false,
  className,
}: ThreadCardProps) {
  if (compact) {
    return (
      <article
        data-slot="thread-card"
        data-tone={tone}
        className={cn(
          '@container flex flex-wrap items-center gap-x-2 gap-y-2 rounded-(--radius-card) bg-card px-3 py-1.5 shadow-(--e1)',
          className,
        )}
      >
        <ToneGlyph tone={tone} />
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h3 className="m-0 min-w-0 truncate text-ui font-semibold text-foreground @lg:max-w-[55%] @lg:flex-none">
            {title}
          </h3>
          <span className="sr-only">{stateLabel}</span>
          <p className="m-0 min-w-0 flex-1 truncate text-ui text-content-secondary @max-lg:sr-only">
            {reason}
          </p>
        </div>
        <div className="flex flex-none gap-1.5">
          {primaryLabel != null && (
            <Button
              variant="primary"
              size="sm"
              onClick={onPrimary}
              className="h-6.5 px-2.25 text-ui"
            >
              {primaryLabel}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={onView}
            className="h-6.5 px-2.25 text-ui text-content-secondary"
          >
            {viewLabel}
          </Button>
        </div>
        {footer != null && <div className="basis-full pb-1">{footer}</div>}
      </article>
    );
  }
  return (
    <article
      data-slot="thread-card"
      data-tone={tone}
      className={cn(
        'flex gap-3 rounded-(--radius-card) bg-card px-4 py-3.5 shadow-(--e1)',
        className,
      )}
    >
      <ToneGlyph tone={tone} className="mt-0.75" />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <h3 className="m-0 min-w-0 truncate text-ui font-semibold text-foreground">{title}</h3>
          <span className="sr-only">{stateLabel}</span>
        </div>
        <p className="mt-0.5 mb-0 text-ui text-content-secondary">{reason}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {primaryLabel != null && (
            <Button
              variant="primary"
              size="sm"
              onClick={onPrimary}
              className="h-6.5 px-2.25 text-ui"
            >
              {primaryLabel}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={onView}
            className="h-6.5 px-2.25 text-ui text-content-secondary"
          >
            {viewLabel}
          </Button>
        </div>
        {footer != null && <div className="mt-3">{footer}</div>}
      </div>
    </article>
  );
}
