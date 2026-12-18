import { cn } from 'cn';
import type { CSSProperties } from 'react';
import {
  cubicBezier,
  frameCountFor,
  frameMidpoints,
  interpolateStops,
  type StrokeLayer,
  type StrokeStrip,
} from '../lib/frame-strip.js';
import { FrameStrip } from './frame-strip.js';

export const LOGO_LOADER_PATHS = [
  'M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60',
  'M16 77C26 62 52 25 74 23C96 21 82 50 57 61',
] as const;

export type LogoLoaderInkStyle = 'mono' | 'accent-tip' | 'amber-tip' | 'dual-tone';

export interface LogoLoaderConfig {
  durationMs: number;
  phaseOffsetPct: number;
  restPct: number;
  elasticStretchPct: number;
  tailFadePct: number;
  baseOpacity: number;
  strokeWidth: number;
  dashRatio: number;
  sizePx: number;
  inkStyle: LogoLoaderInkStyle;
  easing: string;
}

export const DEFAULT_LOGO_LOADER_CONFIG: LogoLoaderConfig = {
  durationMs: 1900,
  phaseOffsetPct: 42,
  restPct: 16,
  elasticStretchPct: 75,
  tailFadePct: 80,
  baseOpacity: 0.18,
  strokeWidth: 8.2,
  dashRatio: 0.42,
  sizePx: 18,
  inkStyle: 'mono',
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
};

export interface LogoLoaderPreset {
  id: 'inkRelay' | 'focusTip' | 'spiralSweep' | 'calmClassic';
  label: string;
  config: LogoLoaderConfig;
}

export const LOGO_LOADER_PRESETS: readonly LogoLoaderPreset[] = [
  {
    id: 'inkRelay',
    label: 'Ink Relay (Default)',
    config: DEFAULT_LOGO_LOADER_CONFIG,
  },
  {
    id: 'focusTip',
    label: 'Focus Accent Tip',
    config: {
      durationMs: 1750,
      phaseOffsetPct: 44,
      restPct: 14,
      elasticStretchPct: 70,
      tailFadePct: 85,
      baseOpacity: 0.2,
      strokeWidth: 8.2,
      dashRatio: 0.4,
      sizePx: 18,
      inkStyle: 'accent-tip',
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    },
  },
  {
    id: 'spiralSweep',
    label: 'Dual-Tone Sweep',
    config: {
      durationMs: 1500,
      phaseOffsetPct: 32,
      restPct: 10,
      elasticStretchPct: 60,
      tailFadePct: 70,
      baseOpacity: 0.16,
      strokeWidth: 8.6,
      dashRatio: 0.34,
      sizePx: 18,
      inkStyle: 'dual-tone',
      easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
    },
  },
  {
    id: 'calmClassic',
    label: 'Calm Classic',
    config: {
      durationMs: 2200,
      phaseOffsetPct: 50,
      restPct: 22,
      elasticStretchPct: 35,
      tailFadePct: 55,
      baseOpacity: 0.24,
      strokeWidth: 8.0,
      dashRatio: 0.52,
      sizePx: 18,
      inkStyle: 'mono',
      easing: 'ease-in-out',
    },
  },
];

function evalEase(t: number, name: string): number {
  const c = Math.min(1, Math.max(0, t));
  if (name === 'linear') return c;
  if (name === 'ease-in-out') return cubicBezier(0.42, 0, 0.58, 1)(c);
  if (name === 'cubic-bezier(0.22, 1, 0.36, 1)') return cubicBezier(0.22, 1, 0.36, 1)(c);
  return cubicBezier(0.4, 0, 0.2, 1)(c);
}

export interface CalligraphicStrokeFrame {
  visible: boolean;
  tailSeg: [number, number];
  midSeg: [number, number];
  tipSeg: [number, number];
  alpha: number;
}

export function evalCalligraphicStroke(
  rawP: number,
  cfg: LogoLoaderConfig,
): CalligraphicStrokeFrame {
  const activeSpan = Math.max(0.4, 1 - cfg.restPct / 100);
  if (rawP >= activeSpan) {
    return { visible: false, tailSeg: [0, 0], midSeg: [0, 0], tipSeg: [0, 0], alpha: 0 };
  }
  const u = rawP / activeSpan;
  const stretch = cfg.elasticStretchPct / 100;
  const baseLen = cfg.dashRatio * 100;
  const minLen = baseLen * (1 - 0.55 * stretch);

  const headCurve = evalEase(u ** (1 - 0.42 * stretch), cfg.easing);
  const tailCurve = evalEase(u ** (1 + 0.65 * stretch), cfg.easing);

  const rawEnd = headCurve * (100 + minLen);
  const rawStart = Math.min(
    rawEnd - Math.max(3, minLen * 0.45),
    tailCurve * (100 + minLen) - baseLen * (1 + 0.45 * stretch),
  );
  const visStart = Math.max(0, rawStart);
  const visEnd = Math.min(100, rawEnd);
  const visLen = Math.max(0, visEnd - visStart);

  const entryAlpha = u < 0.08 ? u / 0.08 : 1;
  const exitAlpha = u > 0.8 ? Math.max(0, 1 - (u - 0.8) / 0.2) : 1;
  const alpha = entryAlpha * exitAlpha;
  const fadeK = cfg.tailFadePct / 100;

  const midStart = visStart + visLen * (0.28 * fadeK);
  const tipStart = visStart + visLen * (0.64 * fadeK);

  return {
    visible: visLen > 0.2,
    tailSeg: [visStart, visLen],
    midSeg: [midStart, Math.max(0, visEnd - midStart)],
    tipSeg: [tipStart, Math.max(0, visEnd - tipStart)],
    alpha,
  };
}

function secondStrokeDelayMs(c: LogoLoaderConfig): number {
  return -Math.round((c.durationMs * (100 - c.phaseOffsetPct)) / 100);
}

export function logoLoaderCssVars(config: Partial<LogoLoaderConfig>): CSSProperties {
  const c = { ...DEFAULT_LOGO_LOADER_CONFIG, ...config };
  const delayMs = secondStrokeDelayMs(c);
  const dash = Math.round(c.dashRatio * 100);
  return {
    '--loader-dur': `${c.durationMs}ms`,
    '--loader-delay': `${delayMs}ms`,
    '--loader-rest-pct': `${c.restPct}%`,
    '--loader-elastic': (c.elasticStretchPct / 100).toFixed(2),
    '--loader-tail-fade': (c.tailFadePct / 100).toFixed(2),
    '--loader-ease': c.easing,
    '--loader-base-opacity': String(c.baseOpacity),
    '--loader-stroke': String(c.strokeWidth),
    '--loader-dash': String(dash),
    '--loader-size': `${c.sizePx}px`,
  } as CSSProperties;
}

type LoaderStop = readonly [
  percent: number,
  dashLength: number,
  dashOffset: number,
  opacity: number,
];

const LOGO_LOADER_KEYFRAMES: Record<'tail' | 'mid' | 'tip', readonly LoaderStop[]> = {
  tail: [
    [0, 0, 0, 0],
    [4, 59.8, 0, 0.252],
    [8, 84, 0, 0.424],
    [16, 100, 0, 0.424],
    [24, 85.4, -14.6, 0.424],
    [32, 63.2, -36.8, 0.424],
    [42, 45.6, -54.4, 0.424],
    [52, 36.7, -63.3, 0.424],
    [62, 32.9, -67.1, 0.424],
    [72, 31.7, -68.3, 0.303],
    [80, 31.5, -68.5, 0.101],
    [84, 0, -100, 0],
    [100, 0, -100, 0],
  ],
  mid: [
    [0, 0, 0, 0],
    [4, 46.4, -13.4, 0.424],
    [8, 65.2, -18.8, 0.712],
    [16, 77.6, -22.4, 0.712],
    [24, 66.3, -33.7, 0.712],
    [32, 49.1, -50.9, 0.712],
    [42, 35.4, -64.6, 0.712],
    [52, 28.5, -71.5, 0.712],
    [62, 25.6, -74.4, 0.712],
    [72, 24.6, -75.4, 0.509],
    [80, 24.4, -75.6, 0.17],
    [84, 0, -100, 0],
    [100, 0, -100, 0],
  ],
  tip: [
    [0, 0, 0, 0],
    [4, 29.2, -30.6, 0.595],
    [8, 41, -43, 1],
    [16, 48.8, -51.2, 1],
    [24, 41.7, -58.3, 1],
    [32, 30.9, -69.1, 1],
    [42, 22.3, -77.7, 1],
    [52, 17.9, -82.1, 1],
    [62, 16.1, -83.9, 1],
    [72, 15.5, -84.5, 0.714],
    [80, 15.4, -84.6, 0.238],
    [84, 0, -100, 0],
    [100, 0, -100, 0],
  ],
};

function loaderLayers(path: number, percent: number): StrokeLayer[] {
  return (['tail', 'mid', 'tip'] as const).map((layer) => {
    const [dasharray = 0, dashoffset = 0, opacity = 0] = interpolateStops(
      LOGO_LOADER_KEYFRAMES[layer],
      percent,
    );
    return { path, dasharray, dashoffset, opacity };
  });
}

const SECOND_STROKE_LEAD_PCT =
  (-secondStrokeDelayMs(DEFAULT_LOGO_LOADER_CONFIG) / DEFAULT_LOGO_LOADER_CONFIG.durationMs) * 100;

const LOGO_LOADER_STRIP: StrokeStrip = {
  paths: LOGO_LOADER_PATHS,
  strokeWidth: DEFAULT_LOGO_LOADER_CONFIG.strokeWidth,
  pathLength: 100,
  frames: frameMidpoints(frameCountFor(DEFAULT_LOGO_LOADER_CONFIG.durationMs)).map((percent) => [
    ...loaderLayers(0, percent),
    ...loaderLayers(1, (percent + SECOND_STROKE_LEAD_PCT) % 100),
  ]),
};

const LOGO_LOADER_MOTION = (
  <FrameStrip
    data-testid="logo-loader-frames"
    strip={LOGO_LOADER_STRIP}
    durationMs={DEFAULT_LOGO_LOADER_CONFIG.durationMs}
  />
);

export function LogoLoader({
  sizePx = DEFAULT_LOGO_LOADER_CONFIG.sizePx,
  className,
}: {
  sizePx?: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-testid="logo-loader"
      className={cn('frame-strip-box block flex-none text-(--text-secondary)', className)}
      style={{ width: sizePx, height: sizePx }}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 100 100"
        fill="none"
        stroke="currentColor"
        strokeWidth={DEFAULT_LOGO_LOADER_CONFIG.strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="cairn-logo-loader-base absolute inset-0 size-full"
      >
        <path d={LOGO_LOADER_PATHS[0]} />
        <path d={LOGO_LOADER_PATHS[1]} />
      </svg>
      {LOGO_LOADER_MOTION}
    </span>
  );
}
