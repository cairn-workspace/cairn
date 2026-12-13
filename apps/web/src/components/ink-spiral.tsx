import { cn } from 'cn';
import { BRAND_GLYPH } from '../lib/brand-mark.js';

const strokes = BRAND_GLYPH.large.d.split(/ (?=M)/);

export function InkSpiral({
  size = 300,
  drawn = 1,
  className,
}: {
  size?: number;
  drawn?: number;
  className?: string;
}) {
  return (
    <div
      data-slot="ink-spiral"
      data-drawn={drawn.toFixed(2)}
      className={cn('relative', className)}
      style={{ width: size, height: size, ['--spiral-rest' as string]: String(1 - drawn) }}
    >
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="-8 -8 116 116"
        className="absolute inset-0 overflow-visible text-content-secondary"
      >
        {strokes.map((part) => (
          <path
            key={part}
            d={part}
            pathLength={1}
            fill="none"
            stroke="currentColor"
            strokeWidth={BRAND_GLYPH.large.band}
            strokeLinecap="round"
            className="spiral-draw"
          />
        ))}
      </svg>
    </div>
  );
}
