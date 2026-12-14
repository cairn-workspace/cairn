import { cn } from 'cn';
import type { CSSProperties } from 'react';

export const LOGO_LOADER_PATHS = [
  'M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60',
  'M16 77C26 62 52 25 74 23C96 21 82 50 57 61',
] as const;

export type LogoLoaderMode = 'comet' | 'breath' | 'sync';

export interface LogoLoaderConfig {
  mode: LogoLoaderMode;
  durationMs: number;
  phaseOffsetPct: number;
  baseOpacity: number;
  strokeWidth: number;
  dashRatio: number;
  scalePulsePct: number;
  sizePx: number;
  easing: string;
}

export const DEFAULT_LOGO_LOADER_CONFIG: LogoLoaderConfig = {
  mode: 'comet',
  durationMs: 1800,
  phaseOffsetPct: 50,
  baseOpacity: 0.22,
  strokeWidth: 8.2,
  dashRatio: 0.48,
  scalePulsePct: 0,
  sizePx: 18,
  easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
};

export function logoLoaderCssVars(config: Partial<LogoLoaderConfig>): CSSProperties {
  const c = { ...DEFAULT_LOGO_LOADER_CONFIG, ...config };
  const delayMs = -Math.round((c.durationMs * c.phaseOffsetPct) / 100);
  const dash = Math.round(c.dashRatio * 100);
  const scalePeak = Number((1 + c.scalePulsePct / 100).toFixed(4));
  return {
    '--loader-dur': `${c.durationMs}ms`,
    '--loader-delay': `${delayMs}ms`,
    '--loader-ease': c.easing,
    '--loader-base-opacity': String(c.baseOpacity),
    '--loader-stroke': String(c.strokeWidth),
    '--loader-dash': String(dash),
    '--loader-size': `${c.sizePx}px`,
    '--loader-scale-peak': String(scalePeak),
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
  const pulse = merged.scalePulsePct > 0;
  return (
    <svg
      aria-hidden="true"
      data-testid="logo-loader"
      data-loader-mode={merged.mode}
      data-loader-pulse={pulse ? 'true' : undefined}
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
        data-testid="logo-loader-stroke"
        className="cairn-logo-loader-fg cairn-logo-loader-fg-1"
        d={LOGO_LOADER_PATHS[0]}
        pathLength={100}
      />
      <path
        data-testid="logo-loader-stroke"
        className="cairn-logo-loader-fg cairn-logo-loader-fg-2"
        d={LOGO_LOADER_PATHS[1]}
        pathLength={100}
      />
    </svg>
  );
}
