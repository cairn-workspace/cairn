import { cn } from 'cn';
import type { ReactElement, SVGProps } from 'react';
import { BRAND_GLYPH, type BrandGlyphSize } from '../lib/brand-mark.js';
import {
  cubicBezier,
  frameCountFor,
  frameMidpoints,
  interpolateStops,
  type StrokeLayer,
  type StrokeStrip,
} from '../lib/frame-strip.js';
import { FrameStrip } from './frame-strip.js';

const strokes = BRAND_GLYPH.large.d.split(/ (?=M)/);

const OPTICAL_TRANSFORM: Record<BrandGlyphSize, string | undefined> = {
  small: 'translate(-5 -5) scale(1.1)',
  large: undefined,
};

const TRACE_DURATION_MS = 2400;
const TRACE_OPACITY = [
  [0, 0],
  [14, 1],
  [54, 1],
  [75, 0],
  [100, 0],
] as const;
const TRACE_OFFSET = [
  [0, 1],
  [38, 0],
  [75, -1],
  [100, -1],
] as const;
const traceEase = cubicBezier(0.42, 0, 0.58, 1);

const traceMotion = new Map<BrandGlyphSize, ReactElement>();

function traceLayers(path: number, percent: number): StrokeLayer {
  const [opacity = 0] = interpolateStops(TRACE_OPACITY, percent, traceEase);
  const [dashoffset = 0] = interpolateStops(TRACE_OFFSET, percent, traceEase);
  return { path, dasharray: [1, 1], dashoffset, opacity };
}

function busyTraceMotion(optical: BrandGlyphSize): ReactElement {
  const cached = traceMotion.get(optical);
  if (cached !== undefined) return cached;
  const transform = OPTICAL_TRANSFORM[optical];
  const strip: StrokeStrip = {
    paths: strokes,
    strokeWidth: BRAND_GLYPH[optical].band,
    pathLength: 1,
    ...(transform === undefined ? {} : { transform }),
    frames: frameMidpoints(frameCountFor(TRACE_DURATION_MS)).map((percent) => [
      traceLayers(0, percent),
      traceLayers(1, (percent + 50) % 100),
    ]),
  };
  const motion = <FrameStrip strip={strip} durationMs={TRACE_DURATION_MS} />;
  traceMotion.set(optical, motion);
  return motion;
}

function BrandGlyphMark({
  optical = 'small',
  dimmed = false,
}: {
  optical?: BrandGlyphSize;
  dimmed?: boolean;
}) {
  const { band, d } = BRAND_GLYPH[optical];
  return (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth={band}
      strokeLinecap="round"
      strokeLinejoin="round"
      transform={OPTICAL_TRANSFORM[optical]}
    >
      <path className={dimmed ? 'brand-glyph-busy-base' : undefined} d={d} />
    </g>
  );
}

export function BrandGlyph({
  optical = 'small',
  busy = false,
  still = false,
  className,
  ...svg
}: { optical?: BrandGlyphSize; busy?: boolean; still?: boolean } & SVGProps<SVGSVGElement>) {
  const { box } = BRAND_GLYPH[optical];
  if (!busy || still) {
    return (
      <svg aria-hidden="true" viewBox={`0 0 ${box} ${box}`} className={className} {...svg}>
        <BrandGlyphMark optical={optical} dimmed={busy} />
      </svg>
    );
  }
  return (
    <span aria-hidden="true" className={cn('frame-strip-box inline-block', className)}>
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${box} ${box}`}
        className="absolute inset-0 size-full"
        {...svg}
      >
        <BrandGlyphMark optical={optical} dimmed />
      </svg>
      {busyTraceMotion(optical)}
    </span>
  );
}
