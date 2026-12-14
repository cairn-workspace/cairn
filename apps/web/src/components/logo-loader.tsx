import { cn } from 'cn';
import type { CSSProperties } from 'react';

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

function bezierY(p1x: number, p1y: number, p2x: number, p2y: number, t: number): number {
  const cx = 3 * p1x;
  const bx = 3 * (p2x - p1x) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * p1y;
  const by = 3 * (p2y - p1y) - cy;
  const ay = 1 - cy - by;
  let x = t;
  for (let i = 0; i < 6; i += 1) {
    const dx = ((ax * x + bx) * x + cx) * x - t;
    const slope = (3 * ax * x + 2 * bx) * x + cx;
    if (Math.abs(slope) < 1e-6) break;
    x = Math.min(1, Math.max(0, x - dx / slope));
  }
  return ((ay * x + by) * x + cy) * x;
}

function evalEase(t: number, name: string): number {
  const c = Math.min(1, Math.max(0, t));
  if (name === 'linear') return c;
  if (name === 'ease-in-out') return bezierY(0.42, 0, 0.58, 1, c);
  if (name === 'cubic-bezier(0.22, 1, 0.36, 1)') return bezierY(0.22, 1, 0.36, 1, c);
  return bezierY(0.4, 0, 0.2, 1, c);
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

export function logoLoaderCssVars(config: Partial<LogoLoaderConfig>): CSSProperties {
  const c = { ...DEFAULT_LOGO_LOADER_CONFIG, ...config };
  const delayMs = -Math.round((c.durationMs * (100 - c.phaseOffsetPct)) / 100);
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

export function LogoLoader({
  config,
  sizePx,
  paused = false,
  reducedMotion = false,
  className,
  style,
}: {
  config?: Partial<LogoLoaderConfig>;
  sizePx?: number;
  paused?: boolean;
  reducedMotion?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const merged: LogoLoaderConfig = {
    ...DEFAULT_LOGO_LOADER_CONFIG,
    ...config,
    ...(sizePx !== undefined ? { sizePx } : {}),
  };
  const vars = logoLoaderCssVars(merged);
  return (
    <svg
      aria-hidden="true"
      data-testid="logo-loader"
      data-loader-ink={merged.inkStyle}
      data-paused={paused ? 'true' : undefined}
      data-reduced-motion={reducedMotion ? 'true' : undefined}
      viewBox="0 0 100 100"
      width={merged.sizePx}
      height={merged.sizePx}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ ...vars, ...style }}
      className={cn('cairn-logo-loader block flex-none text-(--text-secondary)', className)}
    >
      <path className="cairn-logo-loader-base" d={LOGO_LOADER_PATHS[0]} />
      <path className="cairn-logo-loader-base" d={LOGO_LOADER_PATHS[1]} />
      <path
        data-loader-layer="tail"
        className="cairn-logo-loader-fg cairn-logo-loader-tail"
        d={LOGO_LOADER_PATHS[0]}
        pathLength={100}
      />
      <path
        data-loader-layer="mid"
        className="cairn-logo-loader-fg cairn-logo-loader-mid"
        d={LOGO_LOADER_PATHS[0]}
        pathLength={100}
      />
      <path
        data-testid="logo-loader-stroke"
        data-loader-layer="tip"
        className="cairn-logo-loader-fg cairn-logo-loader-tip"
        d={LOGO_LOADER_PATHS[0]}
        pathLength={100}
      />
      <path
        data-loader-layer="tail"
        className="cairn-logo-loader-fg cairn-logo-loader-tail cairn-logo-loader-s2"
        d={LOGO_LOADER_PATHS[1]}
        pathLength={100}
      />
      <path
        data-loader-layer="mid"
        className="cairn-logo-loader-fg cairn-logo-loader-mid cairn-logo-loader-s2"
        d={LOGO_LOADER_PATHS[1]}
        pathLength={100}
      />
      <path
        data-testid="logo-loader-stroke"
        data-loader-layer="tip"
        className="cairn-logo-loader-fg cairn-logo-loader-tip cairn-logo-loader-s2"
        d={LOGO_LOADER_PATHS[1]}
        pathLength={100}
      />
    </svg>
  );
}
