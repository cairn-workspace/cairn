import { useState } from 'react';
import {
  DEFAULT_LOGO_LOADER_CONFIG,
  LogoLoader,
  type LogoLoaderConfig,
  type LogoLoaderMode,
} from '../components/logo-loader.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { writeClipboard } from '../lib/clipboard.js';

type PresetId = 'comet' | 'chase' | 'breath' | 'sync';

const PRESETS: Record<PresetId, { name: string; config: LogoLoaderConfig }> = {
  comet: {
    name: 'Comet (Default)',
    config: DEFAULT_LOGO_LOADER_CONFIG,
  },
  chase: {
    name: 'Dual Chase',
    config: {
      mode: 'comet',
      durationMs: 1350,
      phaseOffsetPct: 35,
      baseOpacity: 0.18,
      strokeWidth: 8.6,
      dashRatio: 0.3,
      scalePulsePct: 0,
      sizePx: 18,
      easing: 'ease-in-out',
    },
  },
  breath: {
    name: 'Breath Stroke',
    config: {
      mode: 'breath',
      durationMs: 2200,
      phaseOffsetPct: 50,
      baseOpacity: 0.32,
      strokeWidth: 8.0,
      dashRatio: 0.72,
      scalePulsePct: 3,
      sizePx: 20,
      easing: 'ease-in-out',
    },
  },
  sync: {
    name: 'Sync Draw',
    config: {
      mode: 'sync',
      durationMs: 2000,
      phaseOffsetPct: 12,
      baseOpacity: 0.15,
      strokeWidth: 8.2,
      dashRatio: 0.85,
      scalePulsePct: 0,
      sizePx: 18,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    },
  },
};

type NumericKey =
  | 'durationMs'
  | 'phaseOffsetPct'
  | 'baseOpacity'
  | 'strokeWidth'
  | 'dashRatio'
  | 'scalePulsePct'
  | 'sizePx';

const SLIDERS: {
  key: NumericKey;
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
}[] = [
  { key: 'durationMs', label: 'Duration', min: 600, max: 3600, step: 50, unit: 'ms' },
  { key: 'phaseOffsetPct', label: 'Phase Offset', min: 0, max: 100, step: 1, unit: '%' },
  { key: 'baseOpacity', label: 'Base Opacity', min: 0, max: 0.6, step: 0.02, unit: '' },
  { key: 'strokeWidth', label: 'Stroke Width', min: 5, max: 12, step: 0.2, unit: '' },
  { key: 'dashRatio', label: 'Dash Length', min: 0.15, max: 1, step: 0.01, unit: '' },
  { key: 'scalePulsePct', label: 'Scale Pulse', min: 0, max: 12, step: 0.5, unit: '%' },
  { key: 'sizePx', label: 'Icon Size', min: 14, max: 32, step: 2, unit: 'px' },
];

const MODE_OPTIONS: { value: LogoLoaderMode; label: string }[] = [
  { value: 'comet', label: 'comet · Light Sweep' },
  { value: 'breath', label: 'breath · Soft Pulse' },
  { value: 'sync', label: 'sync · Synced Draw' },
];

const EASING_OPTIONS = [
  'cubic-bezier(0.4, 0, 0.2, 1)',
  'ease-in-out',
  'cubic-bezier(0.22, 1, 0.36, 1)',
  'linear',
] as const;

const SPEED_OPTIONS = [0.2, 0.5, 1, 1.5] as const;

export function LogoLoaderTuner() {
  const [preset, setPreset] = useState<PresetId>('comet');
  const [custom, setCustom] = useState(false);
  const [config, setConfig] = useState<LogoLoaderConfig>(DEFAULT_LOGO_LOADER_CONFIG);
  const [speed, setSpeed] = useState<number>(1);
  const [paused, setPaused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [copied, setCopied] = useState<'json' | 'css' | null>(null);

  const effectiveConfig: LogoLoaderConfig = {
    ...config,
    durationMs: Math.max(200, Math.round(config.durationMs / speed)),
  };

  const updateField = <K extends keyof LogoLoaderConfig>(key: K, value: LogoLoaderConfig[K]) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
    setCustom(true);
  };

  const selectPreset = (id: PresetId) => {
    setPreset(id);
    setConfig(PRESETS[id].config);
    setCustom(false);
  };

  const cssSnippet = () => {
    const delayMs = -Math.round((config.durationMs * config.phaseOffsetPct) / 100);
    return [
      '.cairn-logo-loader {',
      `  --loader-dur: ${config.durationMs}ms;`,
      `  --loader-delay: ${delayMs}ms;`,
      `  --loader-ease: ${config.easing};`,
      `  --loader-base-opacity: ${config.baseOpacity};`,
      `  --loader-stroke: ${config.strokeWidth};`,
      `  --loader-dash: ${Math.round(config.dashRatio * 100)};`,
      `  --loader-size: ${config.sizePx}px;`,
      '}',
    ].join('\n');
  };

  const copyText = (kind: 'json' | 'css', text: string) => {
    void writeClipboard(text);
    setCopied(kind);
    window.setTimeout(() => setCopied((cur) => (cur === kind ? null : cur)), 1500);
  };

  return (
    <div className="flex w-full flex-col gap-4" data-testid="logo-loader-tuner">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {(Object.keys(PRESETS) as PresetId[]).map((id) => (
            <Button
              key={id}
              size="sm"
              variant={preset === id && !custom ? 'primary' : 'secondary'}
              onClick={() => selectPreset(id)}
            >
              {PRESETS[id].name}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => setPaused((p) => !p)}>
            {paused ? 'Resume' : 'Pause'}
          </Button>
          <Button
            size="sm"
            variant={reducedMotion ? 'primary' : 'secondary'}
            onClick={() => setReducedMotion((r) => !r)}
          >
            Simulate Reduced Motion
          </Button>
          <Button size="sm" variant="secondary" onClick={() => selectPreset(preset)}>
            Reset Preset
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="flex flex-col gap-3 rounded-(--radius-card) border border-border bg-background p-4">
          <div className="flex items-center justify-between text-caption text-content-secondary">
            <span>Coordinator Thinking Pill &amp; Inline Trace</span>
            <span>{custom ? 'Custom' : PRESETS[preset].name}</span>
          </div>

          <div className="flex flex-col gap-3 rounded-(--radius-card) border border-border bg-card p-4">
            <div className="self-end rounded-full bg-muted px-3 py-1.5 text-chat text-foreground">
              Check today&apos;s board progress
            </div>
            <span
              role="status"
              aria-label="Thinking"
              className="inline-flex h-9.5 w-fit items-center rounded-full bg-secondary px-4"
            >
              <LogoLoader config={effectiveConfig} paused={paused} reducedMotion={reducedMotion} />
            </span>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-(--radius-card) border border-border bg-card p-3">
            <div className="flex min-w-0 items-center gap-2">
              <LogoLoader config={effectiveConfig} paused={paused} reducedMotion={reducedMotion} />
              <div className="min-w-0">
                <div className="truncate text-ui text-foreground">
                  Checking repository and live status...
                </div>
                <div className="text-caption text-content-secondary">
                  Inline execution indicator (shared LogoLoader primitive)
                </div>
              </div>
            </div>
            <div className="flex flex-none flex-col items-center gap-1 rounded-(--radius-control) border border-border bg-background px-3 py-2">
              <LogoLoader
                config={{ ...effectiveConfig, sizePx: 48 }}
                paused={paused}
                reducedMotion={reducedMotion}
              />
              <span className="text-caption text-content-secondary">48px Loupe</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-caption text-content-secondary">Playback Speed:</span>
            {SPEED_OPTIONS.map((s) => (
              <Button
                key={s}
                size="sm"
                variant={speed === s ? 'primary' : 'secondary'}
                onClick={() => setSpeed(s)}
              >
                {s}x
              </Button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2 rounded-(--radius-card) border border-border bg-card p-4">
          {SLIDERS.map((def) => {
            const val = config[def.key];
            return (
              <div
                key={def.key}
                className="grid grid-cols-12 items-center gap-2 rounded-(--radius-control) bg-background px-2.5 py-1.5"
              >
                <label
                  htmlFor={`loader-knob-${def.key}`}
                  className="col-span-4 text-caption text-foreground"
                >
                  {def.label}
                </label>
                <div className="col-span-6 flex items-center">
                  <Input
                    id={`loader-knob-${def.key}`}
                    type="range"
                    min={def.min}
                    max={def.max}
                    step={def.step}
                    value={val}
                    onChange={(e) => updateField(def.key, Number(e.target.value))}
                    className="h-5 border-0 bg-transparent px-1 py-0 accent-primary shadow-none focus-visible:ring-0"
                  />
                </div>
                <span className="col-span-2 text-right font-mono text-caption text-content-secondary tabular-nums">
                  {val}
                  {def.unit}
                </span>
              </div>
            );
          })}

          <div className="grid grid-cols-12 items-center gap-2 rounded-(--radius-control) bg-background px-2.5 py-1.5">
            <span className="col-span-4 text-caption text-foreground">Motion Mode</span>
            <div className="col-span-8">
              <Select
                value={config.mode}
                onValueChange={(next) => {
                  if (next) updateField('mode', next as LogoLoaderMode);
                }}
              >
                <SelectTrigger aria-label="Motion Mode" className="h-7 w-full text-caption">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MODE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-12 items-center gap-2 rounded-(--radius-control) bg-background px-2.5 py-1.5">
            <span className="col-span-4 text-caption text-foreground">Easing Curve</span>
            <div className="col-span-8">
              <Select
                value={config.easing}
                onValueChange={(next) => {
                  if (next) updateField('easing', next);
                }}
              >
                <SelectTrigger
                  aria-label="Easing Curve"
                  className="h-7 w-full font-mono text-caption"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {EASING_OPTIONS.map((ease) => (
                    <SelectItem key={ease} value={ease}>
                      {ease}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
            <span className="text-caption text-content-secondary">Export Parameters</span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => copyText('json', JSON.stringify({ preset, ...config }, null, 2))}
              >
                {copied === 'json' ? 'Copied JSON' : 'Copy JSON'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => copyText('css', cssSnippet())}>
                {copied === 'css' ? 'Copied CSS' : 'Copy CSS'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
