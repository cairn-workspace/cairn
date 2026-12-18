import type { NativeTrayGlyph } from '@cairn/shared';
import { cn } from 'cn';

export type GlyphKind = NativeTrayGlyph;

const PIE: Partial<Record<GlyphKind, string>> = {
  quarter: 'M8 8V4.2A3.8 3.8 0 0 1 11.8 8Z',
  half: 'M8 8V4.2A3.8 3.8 0 0 1 8 11.8Z',
  'three-quarter': 'M8 8V4.2A3.8 3.8 0 1 1 4.2 8Z',
};

const DASHED_KINDS = new Set<GlyphKind>(['todo', 'queued', 'ring']);

export function StatusGlyph({
  kind,
  label,
  className,
  outlined = false,
  draw = false,
}: {
  kind: GlyphKind;
  label?: string;
  className?: string;
  outlined?: boolean;
  draw?: boolean;
}) {
  const pie = PIE[kind];
  const dashed = DASHED_KINDS.has(kind);
  return (
    <span
      data-glyph={kind}
      {...(label == null ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label })}
      className={cn('relative inline-block size-4 flex-none select-none', className)}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" className="absolute inset-0 size-full">
        {dashed ? (
          <rect
            x="1.25"
            y="1.25"
            width="13.5"
            height="13.5"
            rx="4"
            strokeDasharray="2.5 2"
            className="i2-badge-dashed"
          />
        ) : (
          <rect
            x="1"
            y="1"
            width="14"
            height="14"
            rx="4"
            className={cn(
              'i2-badge-plate',
              outlined && kind === 'failed' && 'fill-transparent',
              draw && kind === 'done' && 'grow-seal',
            )}
          />
        )}
        {(kind === 'working' || kind === 'progress') && (
          <circle
            cx="8"
            cy="8"
            r="3.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            opacity="0.24"
          />
        )}
        {(kind === 'todo' || kind === 'ring') && (
          <circle cx="8" cy="8" r="1.35" fill="currentColor" opacity="0.82" />
        )}
        {kind === 'queued' && (
          <path
            d="M7.05 5.95 9.35 8l-2.3 2.05"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity="0.84"
          />
        )}
        {kind === 'failed' && (
          <path
            d="M5.6 5.6 10.4 10.4M10.4 5.6 5.6 10.4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        )}
        {kind === 'done' && (
          <path
            d="M5.1 8.2 7.1 10.2 10.9 6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
            pathLength={draw ? 1 : undefined}
            className={draw ? 'grow-cut' : undefined}
          />
        )}
        {kind === 'closed' && (
          <path
            d="M5.6 10.4 10.4 5.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        )}
        {pie != null && (
          <>
            <circle
              cx="8"
              cy="8"
              r="3.8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              opacity="0.32"
            />
            <path d={pie} fill="currentColor" />
          </>
        )}
      </svg>
      {kind === 'attention' && (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="i2-waiting-breathe absolute inset-0 size-full"
        >
          <path
            d="M6.35 6a1.75 1.75 0 0 1 3.35.65c0 1-1.7 1.25-1.7 2.3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="11.2" r="0.85" fill="currentColor" />
        </svg>
      )}
      {(kind === 'working' || kind === 'progress') && (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="glyph-working i2-running-arc absolute inset-0 size-full"
        >
          <path
            d={kind === 'progress' ? 'M8 4.4A3.6 3.6 0 1 1 4.4 8' : 'M8 4.4A3.6 3.6 0 0 1 11.6 8'}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </svg>
      )}
    </span>
  );
}
