import type { SVGProps } from 'react';
import { BRAND_GLYPH, type BrandGlyphSize } from '../lib/brand-mark.js';

const strokes = BRAND_GLYPH.large.d.split(/ (?=M)/);

export function BrandGlyphMark({
  optical = 'small',
  busy = false,
}: {
  optical?: BrandGlyphSize;
  busy?: boolean;
}) {
  const { band, d } = BRAND_GLYPH[optical];
  return (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth={band}
      strokeLinecap="round"
      strokeLinejoin="round"
      transform={optical === 'small' ? 'translate(-5 -5) scale(1.1)' : undefined}
    >
      <path d={d} opacity={busy ? 0.28 : 1} />
      {busy &&
        strokes.map((part) => <path key={part} className="spiral-trace" d={part} pathLength={1} />)}
    </g>
  );
}

export function BrandGlyph({
  optical = 'small',
  busy = false,
  ...svg
}: { optical?: BrandGlyphSize; busy?: boolean } & SVGProps<SVGSVGElement>) {
  const { box } = BRAND_GLYPH[optical];
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${box} ${box}`} {...svg}>
      <BrandGlyphMark optical={optical} busy={busy} />
    </svg>
  );
}
