import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_LOGO_LOADER_CONFIG,
  evalCalligraphicStroke,
  LOGO_LOADER_PATHS,
  LOGO_LOADER_PRESETS,
  type LogoLoaderConfig,
  type LogoLoaderInkStyle,
  logoLoaderCssVars,
} from '../components/logo-loader.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { copyTextWithFeedback } from '../lib/clipboard.js';

const SPEEDS = [0.2, 0.5, 1, 1.5] as const;

const INK_STYLE_OPTIONS: ReadonlyArray<{ value: LogoLoaderInkStyle; label: string }> = [
  { value: 'mono', label: 'Monochrome Ink' },
  { value: 'accent-tip', label: 'Accent Tip' },
  { value: 'amber-tip', label: 'Amber Tip' },
  { value: 'dual-tone', label: 'Dual-Tone Relay' },
];

const EASING_OPTIONS = [
  { value: 'cubic-bezier(0.22, 1, 0.36, 1)', label: 'Calligraphic Ease-Out' },
  { value: 'cubic-bezier(0.4, 0, 0.2, 1)', label: 'Standard Ease' },
  { value: 'ease-in-out', label: 'Ease-In-Out' },
  { value: 'linear', label: 'Linear' },
] as const;

interface SliderSpec {
  key: keyof Pick<
    LogoLoaderConfig,
    | 'elasticStretchPct'
    | 'tailFadePct'
    | 'restPct'
    | 'durationMs'
    | 'phaseOffsetPct'
    | 'dashRatio'
    | 'baseOpacity'
    | 'strokeWidth'
    | 'sizePx'
  >;
  label: string;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
}

const SLIDERS: readonly SliderSpec[] = [
  {
    key: 'elasticStretchPct',
    label: 'Elastic Stretch',
    min: 0,
    max: 100,
    step: 5,
    format: (v) => `${v}%`,
  },
  {
    key: 'tailFadePct',
    label: 'Tail Fade',
    min: 0,
    max: 100,
    step: 5,
    format: (v) => `${v}%`,
  },
  {
    key: 'restPct',
    label: 'Cycle Rest Beat',
    min: 0,
    max: 40,
    step: 2,
    format: (v) => `${v}%`,
  },
  {
    key: 'durationMs',
    label: 'Cycle Duration',
    min: 800,
    max: 3200,
    step: 50,
    format: (v) => `${v}ms`,
  },
  {
    key: 'phaseOffsetPct',
    label: 'Stroke Relay Offset',
    min: 0,
    max: 80,
    step: 2,
    format: (v) => `${v}%`,
  },
  {
    key: 'dashRatio',
    label: 'Dash Ratio',
    min: 0.18,
    max: 0.85,
    step: 0.02,
    format: (v) => v.toFixed(2),
  },
  {
    key: 'baseOpacity',
    label: 'Base Opacity',
    min: 0,
    max: 0.5,
    step: 0.02,
    format: (v) => v.toFixed(2),
  },
  {
    key: 'strokeWidth',
    label: 'Stroke Width',
    min: 5.5,
    max: 11.5,
    step: 0.2,
    format: (v) => v.toFixed(1),
  },
  {
    key: 'sizePx',
    label: 'Icon Size',
    min: 14,
    max: 28,
    step: 2,
    format: (v) => `${v}px`,
  },
];

function resolveLayerColors(
  styleKey: LogoLoaderInkStyle,
  strokeIndex: number,
): { tail: string; mid: string; tip: string } {
  if (styleKey === 'accent-tip') {
    return { tail: 'currentColor', mid: 'currentColor', tip: 'var(--primary)' };
  }
  if (styleKey === 'amber-tip') {
    return { tail: 'currentColor', mid: 'currentColor', tip: 'var(--waiting-ink)' };
  }
  if (styleKey === 'dual-tone') {
    return strokeIndex === 0
      ? { tail: 'currentColor', mid: 'currentColor', tip: 'var(--primary)' }
      : { tail: 'var(--text-faint)', mid: 'currentColor', tip: 'currentColor' };
  }
  return { tail: 'currentColor', mid: 'currentColor', tip: 'currentColor' };
}

function setSegment(
  el: SVGPathElement | null,
  start: number,
  len: number,
  alpha: number,
  color: string,
): void {
  if (!el) return;
  if (len <= 0.1 || alpha <= 0.01) {
    el.style.opacity = '0';
    return;
  }
  el.setAttribute('stroke-dasharray', `${len.toFixed(2)} 200`);
  el.setAttribute('stroke-dashoffset', (-start).toFixed(2));
  el.style.opacity = alpha.toFixed(3);
  el.style.stroke = color;
}

function InteractiveLogoPreview({
  config,
  sizePx,
  speed,
  paused,
  reducedMotion,
}: {
  config: LogoLoaderConfig;
  sizePx: number;
  speed: number;
  paused: boolean;
  reducedMotion: boolean;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const cfgRef = useRef(config);
  const speedRef = useRef(speed);
  const pausedRef = useRef(paused);
  const reducedRef = useRef(reducedMotion);
  cfgRef.current = config;
  speedRef.current = speed;
  pausedRef.current = paused;
  reducedRef.current = reducedMotion;

  useEffect(() => {
    let rafId = 0;
    let simMs = 0;
    let lastTs = performance.now();

    const tick = (ts: number) => {
      const dt = ts - lastTs;
      lastTs = ts;
      if (!pausedRef.current && !reducedRef.current) {
        simMs += dt * speedRef.current;
      }
      const svg = svgRef.current;
      const cfg = cfgRef.current;
      if (svg) {
        const bases = svg.querySelectorAll<SVGPathElement>('[data-tuner-base]');
        const layers = [0, 1].map((idx) => ({
          tail: svg.querySelector<SVGPathElement>(`[data-tuner-layer="tail-${idx}"]`),
          mid: svg.querySelector<SVGPathElement>(`[data-tuner-layer="mid-${idx}"]`),
          tip: svg.querySelector<SVGPathElement>(`[data-tuner-layer="tip-${idx}"]`),
        }));

        if (reducedRef.current) {
          bases.forEach((b) => {
            b.style.opacity = '0.85';
          });
          layers.forEach((s) => {
            if (s.tail) s.tail.style.opacity = '0';
            if (s.mid) s.mid.style.opacity = '0';
            if (s.tip) s.tip.style.opacity = '0';
          });
        } else {
          bases.forEach((b) => {
            b.style.opacity = String(cfg.baseOpacity);
          });
          const dur = Math.max(400, cfg.durationMs);
          const p1 = (simMs % dur) / dur;
          const p2 = ((simMs + dur * (1 - cfg.phaseOffsetPct / 100)) % dur) / dur;
          const fadeK = cfg.tailFadePct / 100;

          [p1, p2].forEach((p, idx) => {
            const frame = evalCalligraphicStroke(p, cfg);
            const s = layers[idx];
            if (!s) return;
            const colors = resolveLayerColors(cfg.inkStyle, idx);
            if (!frame.visible) {
              if (s.tail) s.tail.style.opacity = '0';
              if (s.mid) s.mid.style.opacity = '0';
              if (s.tip) s.tip.style.opacity = '0';
              return;
            }
            const tailAlpha = frame.alpha * (1 - 0.72 * fadeK);
            const midAlpha = frame.alpha * (1 - 0.36 * fadeK);
            setSegment(s.tail, frame.tailSeg[0], frame.tailSeg[1], tailAlpha, colors.tail);
            setSegment(s.mid, frame.midSeg[0], frame.midSeg[1], midAlpha, colors.mid);
            setSegment(s.tip, frame.tipSeg[0], frame.tipSeg[1], frame.alpha, colors.tip);
          });
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const vars = useMemo(() => logoLoaderCssVars(config), [config]);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      viewBox="0 0 100 100"
      width={sizePx}
      height={sizePx}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ ...vars, strokeWidth: config.strokeWidth }}
      className="block flex-none text-(--text-secondary)"
    >
      <path data-tuner-base="0" d={LOGO_LOADER_PATHS[0]} />
      <path data-tuner-base="1" d={LOGO_LOADER_PATHS[1]} />
      <path data-tuner-layer="tail-0" d={LOGO_LOADER_PATHS[0]} pathLength={100} />
      <path data-tuner-layer="mid-0" d={LOGO_LOADER_PATHS[0]} pathLength={100} />
      <path data-tuner-layer="tip-0" d={LOGO_LOADER_PATHS[0]} pathLength={100} />
      <path data-tuner-layer="tail-1" d={LOGO_LOADER_PATHS[1]} pathLength={100} />
      <path data-tuner-layer="mid-1" d={LOGO_LOADER_PATHS[1]} pathLength={100} />
      <path data-tuner-layer="tip-1" d={LOGO_LOADER_PATHS[1]} pathLength={100} />
    </svg>
  );
}

export function LogoLoaderTuner() {
  const idPrefix = useId();
  const [config, setConfig] = useState<LogoLoaderConfig>(DEFAULT_LOGO_LOADER_CONFIG);
  const [activePreset, setActivePreset] = useState<string>('inkRelay');
  const [speed, setSpeed] = useState<number>(1);
  const [paused, setPaused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [showStatusText, setShowStatusText] = useState(true);
  const [copied, setCopied] = useState<'json' | 'css' | null>(null);

  const previewStyle = useMemo(() => logoLoaderCssVars(config), [config]);

  const updateKey = <K extends keyof LogoLoaderConfig>(key: K, value: LogoLoaderConfig[K]) => {
    setActivePreset('custom');
    setConfig((prev) => ({ ...prev, [key]: value }));
  };

  const applyPreset = (id: string, next: LogoLoaderConfig) => {
    setActivePreset(id);
    setConfig(next);
  };

  const exportJson = () => {
    const payload = JSON.stringify({ preset: activePreset, ...config }, null, 2);
    copyTextWithFeedback(
      payload,
      () => {
        setCopied('json');
        window.setTimeout(() => setCopied(null), 1400);
      },
      () => {},
    );
  };

  const exportCss = () => {
    const delayMs = -Math.round((config.durationMs * (100 - config.phaseOffsetPct)) / 100);
    const css = [
      '.cairn-logo-loader {',
      `  --loader-dur: ${config.durationMs}ms;`,
      `  --loader-delay: ${delayMs}ms;`,
      `  --loader-rest-pct: ${config.restPct}%;`,
      `  --loader-elastic: ${(config.elasticStretchPct / 100).toFixed(2)};`,
      `  --loader-tail-fade: ${(config.tailFadePct / 100).toFixed(2)};`,
      `  --loader-ease: ${config.easing};`,
      `  --loader-base-opacity: ${config.baseOpacity};`,
      `  --loader-stroke: ${config.strokeWidth};`,
      `  --loader-dash: ${Math.round(config.dashRatio * 100)};`,
      `  --loader-size: ${config.sizePx}px;`,
      '}',
    ].join('\n');
    copyTextWithFeedback(
      css,
      () => {
        setCopied('css');
        window.setTimeout(() => setCopied(null), 1400);
      },
      () => {},
    );
  };

  return (
    <div
      data-testid="logo-loader-tuner"
      className="flex flex-col gap-4 rounded-(--radius-card) border border-(--border) bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {LOGO_LOADER_PRESETS.map((preset) => (
            <Button
              key={preset.id}
              type="button"
              size="sm"
              variant={activePreset === preset.id ? 'primary' : 'secondary'}
              onClick={() => applyPreset(preset.id, preset.config)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {SPEEDS.map((s) => (
            <Button
              key={s}
              type="button"
              size="sm"
              variant={speed === s ? 'secondary' : 'ghost'}
              onClick={() => setSpeed(s)}
            >
              {s}x
            </Button>
          ))}
          <Button
            type="button"
            size="sm"
            variant={paused ? 'primary' : 'secondary'}
            onClick={() => setPaused((v) => !v)}
          >
            {paused ? 'Resume' : 'Pause'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={reducedMotion ? 'primary' : 'secondary'}
            onClick={() => setReducedMotion((v) => !v)}
          >
            {reducedMotion ? 'Reduced Motion: On' : 'Reduced Motion'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={showStatusText ? 'primary' : 'secondary'}
            onClick={() => setShowStatusText((v) => !v)}
          >
            {showStatusText ? 'Status Text: On' : 'Icon Only'}
          </Button>
        </div>
      </div>

      <div
        style={previewStyle}
        className="grid gap-3 rounded-(--radius-card) border border-(--border) bg-background p-4 sm:grid-cols-3"
      >
        <div className="flex flex-col gap-2">
          <span className="text-caption text-content-secondary">Coordinator Thinking Pill</span>
          <div className="flex min-h-14 items-center">
            <span className="inline-flex h-9.5 w-fit items-center gap-2 rounded-full bg-secondary px-4">
              <InteractiveLogoPreview
                config={config}
                sizePx={config.sizePx}
                speed={speed}
                paused={paused}
                reducedMotion={reducedMotion}
              />
              {showStatusText && (
                <>
                  <span
                    className={
                      paused || reducedMotion
                        ? 'text-ui text-(--text-secondary)'
                        : 'text-ui text-(--text-secondary) shimmer motion-reduce:shimmer-none'
                    }
                  >
                    Thinking
                  </span>
                  <span className="tabular-nums text-caption text-content-secondary">· 8s</span>
                </>
              )}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-caption text-content-secondary">Inline Trace Row</span>
          <div className="flex min-h-14 items-center gap-2 text-ui text-(--text-secondary)">
            <InteractiveLogoPreview
              config={config}
              sizePx={Math.max(14, config.sizePx - 2)}
              speed={speed}
              paused={paused}
              reducedMotion={reducedMotion}
            />
            <span
              className={paused || reducedMotion ? undefined : 'shimmer motion-reduce:shimmer-none'}
            >
              Checking worktree…
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-caption text-content-secondary">48px Inspection Loupe</span>
          <div className="flex min-h-14 items-center justify-center rounded-(--radius-control) bg-secondary">
            <InteractiveLogoPreview
              config={config}
              sizePx={48}
              speed={speed}
              paused={paused}
              reducedMotion={reducedMotion}
            />
          </div>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {SLIDERS.map((spec) => {
          const inputId = `${idPrefix}-${spec.key}`;
          const value = config[spec.key];
          return (
            <label
              key={spec.key}
              htmlFor={inputId}
              className="flex flex-col gap-1.5 text-caption text-(--text-secondary)"
            >
              <span className="flex items-center justify-between gap-2">
                <span>{spec.label}</span>
                <span className="font-mono text-foreground">{spec.format(value)}</span>
              </span>
              <Input
                id={inputId}
                type="range"
                min={spec.min}
                max={spec.max}
                step={spec.step}
                value={value}
                onChange={(e) => updateKey(spec.key, Number(e.target.value))}
                className="h-6 cursor-pointer border-0 bg-transparent px-1 shadow-none"
              />
            </label>
          );
        })}

        <label
          htmlFor={`${idPrefix}-ink-style`}
          className="flex flex-col gap-1.5 text-caption text-(--text-secondary)"
        >
          <span>Ink Style</span>
          <select
            id={`${idPrefix}-ink-style`}
            value={config.inkStyle}
            onChange={(e) => updateKey('inkStyle', e.target.value as LogoLoaderInkStyle)}
            className="h-8 rounded-(--radius-control) border border-(--border) bg-background px-2 text-ui text-foreground"
          >
            {INK_STYLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <label
          htmlFor={`${idPrefix}-easing`}
          className="flex flex-col gap-1.5 text-caption text-(--text-secondary)"
        >
          <span>Easing Curve</span>
          <select
            id={`${idPrefix}-easing`}
            value={config.easing}
            onChange={(e) => updateKey('easing', e.target.value)}
            className="h-8 rounded-(--radius-control) border border-(--border) bg-background px-2 text-ui text-foreground"
          >
            {EASING_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-(--border) pt-3">
        <span className="text-caption text-content-secondary">
          Preview-only P8 parameter surface — never rendered inside production /app routes.
        </span>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={exportJson}>
            {copied === 'json' ? 'Copied JSON' : 'Copy JSON'}
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={exportCss}>
            {copied === 'css' ? 'Copied CSS' : 'Copy CSS'}
          </Button>
        </div>
      </div>
    </div>
  );
}
