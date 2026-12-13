import { cn } from 'cn';
import { useId } from 'react';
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
  const filterId = `ink-${useId().replace(/[^a-zA-Z0-9-]/g, '')}`;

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
        <defs>
          <filter id={filterId} x="-10%" y="-10%" width="120%" height="120%">
            <feTurbulence
              type="fractalNoise"
              baseFrequency="1.5"
              numOctaves={2}
              seed={7}
              result="warp"
            />
            <feDisplacementMap
              in="SourceGraphic"
              in2="warp"
              scale={0.85}
              xChannelSelector="R"
              yChannelSelector="G"
              result="rough"
            />
            <feTurbulence
              type="fractalNoise"
              baseFrequency="2.6"
              numOctaves={1}
              seed={2}
              result="grain"
            />
            <feColorMatrix
              in="grain"
              type="matrix"
              values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -3.2 2.55"
              result="holes"
            />
            <feComposite in="rough" in2="holes" operator="in" />
          </filter>
        </defs>
        <g filter={`url(#${filterId})`}>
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
        </g>
      </svg>
    </div>
  );
}
