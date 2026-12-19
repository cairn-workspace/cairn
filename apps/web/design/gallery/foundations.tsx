import { cn } from 'cn';
import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import designDoc from '../../DESIGN.md?raw';
import { BrandGlyph } from '../../src/components/brand-glyph.js';
import { type GlyphKind, StatusGlyph } from '../../src/components/status-glyph.js';
import { Button } from '../../src/components/ui/button.js';
import { writeClipboard } from '../../src/lib/clipboard.js';
import { docChecks, type GalleryTheme, parseFrontmatter } from './design-doc.js';
import { LogoLoaderTuner } from './logo-loader-tuner.js';
import {
  computedColor,
  computedLength,
  contrast,
  over,
  rawToken,
  rgba,
  tokenHex,
} from './measure.js';
import { Section, Specimen } from './specimen.js';

const DOC = parseFrontmatter(designDoc);

const STONES = [
  {
    name: 'popover',
    cssVar: '--popover',
    width: '46%',
    radius: 'var(--radius-card)',
    shadow: 'var(--popover-edge)',
  },
  {
    name: 'card',
    cssVar: '--card',
    width: '64%',
    radius: 'var(--radius-card)',
    shadow: 'var(--e1)',
  },
  {
    name: 'sheet',
    cssVar: '--background',
    width: '82%',
    radius: 'var(--radius-sheet)',
    shadow: 'var(--sheet-edge)',
  },
  {
    name: 'canvas',
    cssVar: '--canvas',
    width: '100%',
    radius: 'var(--radius-sheet)',
    shadow: 'var(--edge-ring)',
  },
];

const INK = [
  { name: 'ink', cssVar: '--foreground', use: 'Titles, body and labels', need: 4.5 },
  {
    name: 'ink-2',
    cssVar: '--text-secondary',
    use: 'Meta, status, timestamps, icons',
    need: 4.5,
  },
  { name: 'icon', cssVar: '--icon', use: 'Icons next to a label', need: 3 },
  {
    name: 'ink-3',
    cssVar: '--text-faint',
    use: 'Disabled controls and decoration, never reading text',
    need: 3,
  },
  { name: 'link', cssVar: '--chat-link', use: 'Links and accent text', need: 4.5 },
  { name: 'attention-text', cssVar: '--accent-text', use: 'Needs you: ochre text', need: 4.5 },
  { name: 'running-text', cssVar: '--running-text', use: 'Running agents', need: 4.5 },
  { name: 'destructive', cssVar: '--destructive', use: 'Danger', need: 4.5 },
];

const SEMANTIC = [
  ['primary', '--primary'],
  ['focus', '--focus-ring'],
  ['select', '--select-fill'],
  ['attention', '--card-button'],
  ['attention-hover', '--accent-hover'],
  ['spot-soft', '--spot-soft'],
  ['running', '--running'],
  ['running-bar', '--running-bar'],
  ['destructive', '--destructive'],
  ['badge-attention', '--badge-attention'],
  ['secondary', '--secondary'],
  ['menu-hover', '--menu-hover'],
  ['border-subtle', '--border-subtle'],
  ['border', '--border'],
  ['border-strong', '--border-strong'],
] as const;

const TYPE = [
  {
    name: 'Display',
    cls: 'voice-greeting text-greeting',
    sample: 'Good afternoon, ian',
    token: '--type-greeting',
    weight: 600,
  },
  {
    name: 'Title',
    cls: 'font-heading text-title font-title',
    sample: 'Waiting on you',
    token: '--type-title',
    weight: 600,
  },
  {
    name: 'Body',
    cls: 'text-body',
    sample: 'Wire weekly review packs into the digest job',
    token: '--type-body',
    weight: 400,
  },
  {
    name: 'Reply',
    cls: 'text-reply',
    sample: 'Round 6 found no /work in the orb; fixed, round 7 is running.',
    token: '--type-body',
    weight: 400,
  },
  {
    name: 'UI',
    cls: 'text-ui',
    sample: 'Buttons, menu rows, meta and everything you click',
    token: '--type-ui',
    weight: 400,
  },
  {
    name: 'Code',
    cls: 'font-mono text-code',
    sample: 'pnpm exec vitest run',
    token: '--type-code',
    weight: 400,
  },
  {
    name: 'Caption',
    cls: 'text-caption font-medium text-content-secondary',
    sample: 'Badges and group labels',
    token: '--type-caption',
    weight: 500,
  },
];

const RADII = [
  {
    use: 'Marks, checkboxes, keycaps, inline tags',
    expr: 'var(--radius-mark)',
    token: '--radius-mark',
  },
  { use: 'Tiles, chips, inline code', expr: 'var(--radius-tile)', token: '--radius-tile' },
  {
    use: 'Fields, menu rows, icon plates, a panel-head search field',
    expr: 'var(--radius-control)',
    token: '--radius-control',
  },
  { use: 'Sheets only', expr: 'var(--radius-sheet)', token: '--radius-sheet' },
  {
    use: 'Cards, in-text blocks, the composer, menus, popovers, every dialog',
    expr: 'var(--radius-card)',
    token: '--radius-card',
  },
  {
    use: 'The Settings window, chat bubbles',
    expr: 'var(--radius-window)',
    token: '--radius-window',
  },
  {
    use: 'Single-line controls up to 36px: buttons, search fields, segments (rounded-full)',
    expr: 'var(--radius-pill)',
    token: '--radius-pill',
  },
];

const MOTION = [
  { name: 'Hover and press', dur: '--dur-fast', ease: '--ease-standard' },
  { name: 'Dialog, disclosure, slide', dur: '--dur-overlay', ease: '--ease-out-strong' },
  { name: 'Popovers, tooltips, menus', dur: null, ease: '--ease-out-expo' },
];

const ELEVATIONS = [
  {
    name: 'L0 flat',
    token: 'fill only',
    cls: 'rounded-(--radius-card) bg-group',
    box: { top: '30%', left: '5%', height: '46%', width: '27%' },
  },
  {
    name: 'L1 resting',
    token: '--e1',
    cls: 'rounded-(--radius-card) bg-card shadow-(--e1)',
    box: { top: '20%', left: '37%', height: '46%', width: '26%' },
  },
  {
    name: 'L2 floating',
    token: '--popover-edge',
    cls: 'rounded-(--radius-card) bg-popover shadow-(--popover-edge)',
    box: { top: '10%', left: '68%', height: '56%', width: '27%' },
  },
];

export function FoundationsHero({ theme }: { theme: GalleryTheme }) {
  const result = runDocCheck(theme);
  return (
    <div className="grid grid-cols-1 items-end gap-12 pt-6 lg:grid-cols-2">
      <div>
        <p className="m-0 max-w-100 text-body text-content-secondary">
          Cairn: a neutral window with sheets laid on it and popovers floating above. Blue is what
          you act on, ochre is what waits on you, green is what is working. In{' '}
          {theme === 'dark'
            ? 'dark the window is lighter than its sheets'
            : 'light each layer is a step whiter than the one below'}
          , and each group on the trail carries one status mark.
        </p>
        <a
          href="#doc-check"
          className="mt-6 inline-flex items-center gap-2 rounded-(--radius-card) bg-card px-3.5 py-2.5 text-ui text-foreground no-underline shadow-(--e1)"
        >
          <span
            className={cn(
              'size-2 rounded-full',
              result.failed.length === 0 ? 'bg-running' : 'bg-(--badge-attention)',
            )}
          />
          {result.failed.length === 0
            ? `DESIGN.md matches ${result.checks.length} ${theme} values`
            : `${result.failed.length} of ${result.checks.length} ${theme} values differ from DESIGN.md`}
        </a>
      </div>
      <div className="flex flex-col items-center">
        <div className="mb-1 flex items-center gap-2">
          <span className="h-6 w-11 rounded-full bg-primary shadow-(--e1)" />
          <span className="text-ui text-content-secondary">accent {tokenHex('--primary')}</span>
          <span className="h-6 w-11 rounded-full bg-(--card-button) shadow-(--e1)" />
          <span className="text-ui text-content-secondary">
            attention {tokenHex('--card-button')}
          </span>
        </div>
        {STONES.map((stone) => (
          <div
            key={stone.name}
            className="-mt-1.5 flex h-15 items-center justify-between px-5"
            style={{
              width: stone.width,
              background: `var(${stone.cssVar})`,
              borderRadius: stone.radius,
              boxShadow: stone.shadow,
            }}
          >
            <span className="text-ui font-medium text-foreground">{stone.name}</span>
            <span className="text-ui text-content-secondary">{tokenHex(stone.cssVar)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ColorSection() {
  const card = rgba('var(--card)');
  return (
    <Section
      id="color"
      title="Color"
      lede="Two reading inks and a faint non-reading tier on the window, sheet and popover layers; three border tiers. Blue is the interactive accent, ochre means it waits on you, green means it is working. Ratios are measured live against the card."
    >
      <Specimen
        id="ink-on-the-card"
        title="Ink on the card"
        note="WCAG 2.x contrast, text needs 4.5, labeled icons 3"
      >
        <div className="-my-3 w-full divide-y divide-border-subtle">
          {INK.map((ink) => {
            const k = contrast(over(rgba(`var(${ink.cssVar})`), card), card);
            const pass = k >= ink.need;
            return (
              <div key={ink.name} className="flex items-center gap-6 py-3">
                <div className="w-28 flex-none">
                  <div className="font-mono text-code text-content-secondary">{ink.name}</div>
                  <div className="text-caption text-content-secondary">{tokenHex(ink.cssVar)}</div>
                </div>
                {ink.need < 4.5 ? (
                  <div className="flex min-w-0 flex-auto items-center gap-2 text-body text-content-secondary">
                    <span
                      aria-hidden="true"
                      className="inline-block size-3 flex-none rounded-full"
                      style={{ background: `var(${ink.cssVar})` }}
                    />
                    <span className="min-w-0">{ink.use}</span>
                  </div>
                ) : (
                  <div
                    className="min-w-0 flex-auto text-body"
                    style={{ color: `var(${ink.cssVar})` }}
                  >
                    {ink.use}
                  </div>
                )}
                <div className="w-24 flex-none text-right">
                  <div className="text-ui text-foreground tabular-nums">{k.toFixed(2)}</div>
                  <div
                    className={cn(
                      'text-caption',
                      pass ? 'text-content-secondary' : 'text-destructive',
                    )}
                  >
                    {pass ? `passes ${ink.need}` : `below ${ink.need}`}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </Specimen>
      <Specimen id="semantic-slots" title="Semantic slots" note="Click a value to copy it">
        <div className="grid w-full grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
          {SEMANTIC.map(([name, cssVar]) => (
            <Swatch key={name} name={name} cssVar={cssVar} />
          ))}
        </div>
      </Specimen>
    </Section>
  );
}

function Swatch({ name, cssVar }: { name: string; cssVar: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const value = rgba(`var(${cssVar})`);
  const shown = value.a < 0.999 ? computedColor(`var(${cssVar})`) : tokenHex(cssVar);
  return (
    <Button
      variant="ghost"
      className="h-auto flex-col items-stretch gap-0 overflow-hidden border-border bg-card p-0 text-left font-normal hover:bg-card dark:hover:bg-card"
      onClick={() => {
        void writeClipboard(`var(${cssVar})`).then((ok) => setCopied(ok));
      }}
    >
      <span
        className="block h-12 w-full border-b border-border"
        style={{ background: `var(${cssVar})` }}
      />
      <span className="flex flex-col gap-0.5 px-2.5 py-2">
        <span className="text-ui font-medium text-foreground">{name}</span>
        <span className="truncate font-mono text-code text-content-secondary">
          {copied ? 'Copied' : shown}
        </span>
      </span>
    </Button>
  );
}

export function TypeSection() {
  return (
    <Section
      id="type"
      title="Type"
      lede="Display 32, title 18, body 16, UI 14, code 13, caption 12. The system UI font (SF Pro on macOS) for everything but the greeting serif and JetBrains Mono for code and times."
    >
      <Specimen
        id="scale"
        title="Scale"
        note="Tailwind keys text-greeting, text-title, text-body, text-reply, text-ui, text-code, text-caption"
      >
        <div className="-my-3 w-full divide-y divide-border-subtle">
          {TYPE.map((row) => (
            <div key={row.name} className="flex items-baseline gap-6 py-3.5">
              <div className="w-28 flex-none text-ui text-content-secondary">
                <div className="font-medium text-content-secondary">{row.name}</div>
                {computedLength(`var(${row.token})`).replace(/(\.\d)\d+/, '$1')} / {row.weight}
              </div>
              <div className={cn('min-w-0 flex-auto truncate text-foreground', row.cls)}>
                {row.sample}
              </div>
            </div>
          ))}
        </div>
      </Specimen>
    </Section>
  );
}

const STATUS_KINDS: readonly GlyphKind[] = [
  'todo',
  'queued',
  'ring',
  'attention',
  'quarter',
  'half',
  'three-quarter',
  'done',
  'failed',
  'closed',
];

const PR_STATE_ICON = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
} as const;
const PR_GLYPH_TONE = {
  open: 'text-pr-open',
  draft: 'text-content-secondary',
  merged: 'text-pr-merged',
  closed: 'text-pr-failed',
} as const;
const PR_NUDGE: Partial<Record<keyof typeof PR_STATE_ICON, string>> = {
  draft: '0.5px -0.25px',
  merged: '1px -1px',
};

function PrGlyph({ state }: { state: keyof typeof PR_STATE_ICON }) {
  const Icon = PR_STATE_ICON[state];
  return (
    <Icon
      aria-hidden
      className={cn('size-4 flex-none stroke-2!', PR_GLYPH_TONE[state])}
      style={{ translate: PR_NUDGE[state] }}
    />
  );
}

const ALIGNMENT_GLYPHS: readonly { name: string; glyph: ReactNode }[] = [
  ...STATUS_KINDS.map((kind) => ({ name: kind, glyph: <StatusGlyph kind={kind} /> })),
  ...STATUS_KINDS.filter((kind) => kind === 'failed').map((kind) => ({
    name: `${kind} outlined`,
    glyph: <StatusGlyph kind={kind} outlined />,
  })),
  { name: 'coordinator', glyph: <BrandGlyph className="size-4 flex-none" /> },
  ...(['open', 'draft', 'merged', 'closed'] as const).map((state) => ({
    name: `pr ${state}`,
    glyph: <PrGlyph state={state} />,
  })),
];

function GlyphAlignmentSheet() {
  return (
    <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
      {ALIGNMENT_GLYPHS.map(({ name, glyph }) => (
        <figure
          key={name}
          data-glyph-cell={name}
          className="m-0 flex flex-col items-center gap-1.5"
        >
          <span className="relative grid size-12 place-items-center rounded-(--radius-control) bg-background text-foreground">
            <span
              aria-hidden
              className="absolute inset-x-0 top-1/2 h-px bg-(--focus-ring) opacity-50"
            />
            <span
              aria-hidden
              className="absolute inset-y-0 left-1/2 w-px bg-(--focus-ring) opacity-50"
            />
            <span data-glyph-box="" className="relative grid size-4 place-items-center">
              {glyph}
            </span>
          </span>
          <figcaption className="text-caption text-content-secondary">{name}</figcaption>
        </figure>
      ))}
    </div>
  );
}

export function ShapeSection() {
  const pad = Number.parseFloat(computedLength('var(--menu-pad)'));
  const menu = Number.parseFloat(computedLength('var(--radius-card)'));
  return (
    <Section
      id="shape"
      title="Shape"
      lede="Bigger surfaces get rounder corners. An inner row's radius is its container's radius minus the padding between them."
    >
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
        <Specimen
          id="concentric-corners"
          title="Concentric corners"
          note={`${menu}px menu − ${pad}px padding = ${menu - pad}px rows`}
          stage="canvas"
        >
          <div
            className="w-60 bg-popover shadow-(--popover-edge)"
            style={{ borderRadius: 'var(--radius-card)', padding: 'var(--menu-pad)' }}
          >
            {['Rename', 'Duplicate', 'Move to project'].map((label, i) => (
              <div
                key={label}
                className={cn(
                  'flex h-8 items-center px-2.5 text-ui',
                  i === 0 && 'bg-(--menu-hover)',
                )}
                style={{ borderRadius: 'var(--radius-control)' }}
              >
                {label}
              </div>
            ))}
          </div>
        </Specimen>
        <Specimen
          id="glyph-alignment"
          title="Glyph alignment"
          note="Every state and mark on one crosshair; CI measures each glyph's ink centre against its box"
        >
          <GlyphAlignmentSheet />
        </Specimen>
        <Specimen id="radius-scale" title="Radius scale">
          <div className="-my-3 w-full divide-y divide-border-subtle">
            {RADII.map((r) => {
              const px = computedLength(r.expr);
              return (
                <div key={r.token} className="flex items-center gap-4 py-2.5">
                  <span
                    className="size-9 flex-none border-t-2 border-l-2 border-foreground opacity-80"
                    style={{ borderTopLeftRadius: px }}
                  />
                  <span className="min-w-0 flex-auto">
                    <span className="block text-ui text-foreground">{r.use}</span>
                    <span className="font-mono text-code text-content-secondary">{r.token}</span>
                  </span>
                  <span className="text-ui text-content-secondary tabular-nums">{px}</span>
                </div>
              );
            })}
          </div>
        </Specimen>
      </div>
    </Section>
  );
}

export function ElevationSection() {
  return (
    <Section
      id="elevation"
      title="Elevation"
      lede="Three layers. L0 is flat and layered by fill, L1 rests on the page, L2 floats off it: menus, popovers, toasts and every dialog share one edge and differ by the scrim. Sheets and the selection capsule are materials, not layers. No other shadow."
    >
      <Specimen id="three-heights" title="Three layers" stage="canvas" className="p-0">
        <div className="relative h-72 w-full">
          {ELEVATIONS.map((e) => (
            <div key={e.token} className={cn('absolute p-4', e.cls)} style={e.box}>
              <b className="block text-ui font-medium">{e.name}</b>
              <span className="font-mono text-code text-content-secondary">{e.token}</span>
            </div>
          ))}
        </div>
      </Specimen>
    </Section>
  );
}

export function MotionSection() {
  const [played, setPlayed] = useState(false);
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return (
    <Section
      id="motion"
      title="Motion"
      lede="The stone is quiet. Every transition takes one of these durations and curves; play them together to compare."
    >
      <Specimen id="durations-and-curves" title="Durations and curves">
        <div className="flex w-full flex-col gap-1">
          <div className="mb-3">
            <Button onClick={() => setPlayed((p) => !p)}>{played ? 'Reset' : 'Play all'}</Button>
          </div>
          {MOTION.map((m) => {
            const duration = m.dur == null ? '200ms' : rawToken(m.dur);
            return (
              <div key={m.name} className="flex items-center gap-6 py-2.5">
                <div className="w-44 flex-none">
                  <div className="text-ui text-foreground">{m.name}</div>
                  <div className="font-mono text-code text-content-secondary">{m.ease}</div>
                </div>
                <div className="relative h-1 flex-auto rounded-full bg-(--running-track)">
                  <span
                    className="absolute inset-y-0 right-4 left-0"
                    style={{
                      translate: played ? '100% 0' : '0 0',
                      transition: reduceMotion ? 'none' : `translate ${duration} var(${m.ease})`,
                    }}
                  >
                    <span className="absolute -top-1.5 left-0 size-4 rounded-full bg-primary shadow-(--e1)" />
                  </span>
                </div>
                <div className="w-14 flex-none text-right text-ui text-content-secondary tabular-nums">
                  {duration}
                </div>
              </div>
            );
          })}
        </div>
      </Specimen>
      <Specimen
        id="logo-loader-tuner"
        title="Logo loading animation (P8)"
        note="Parameterized Cairn two-stroke logo loader tuner. Adjust knobs directly and export CSS/JSON; dev sliders never ship in production /app."
      >
        <LogoLoaderTuner />
      </Specimen>
    </Section>
  );
}

function runDocCheck(theme: GalleryTheme) {
  const { checks, unmapped } = docChecks(DOC, theme);
  const failed = checks.flatMap((check) => {
    const got =
      check.kind === 'length' ? computedLength(check.cssExpr) : computedColor(check.cssExpr);
    const want = check.kind === 'length' ? check.expected : computedColor(check.expected);
    return got === want ? [] : [{ ...check, got }];
  });
  return { checks, unmapped, failed };
}

const DOC_GROUPS: [string, (key: string) => boolean][] = [
  ['Corners', (k) => k.startsWith('rounded.')],
  ['Running', (k) => k.startsWith('running')],
  ['Ink', (k) => k.startsWith('ink') || k === 'icon'],
  ['Overlay', (k) => k === 'backdrop'],
  [
    'Surfaces',
    (k) =>
      ['canvas', 'sheet', 'card', 'popover', 'select', 'hover', 'line', 'rule', 'divider'].includes(
        k,
      ),
  ],
  ['Actions', () => true],
];

function docGroup(key: string): string {
  return DOC_GROUPS.find(([, match]) => match(key))?.[0] ?? 'Actions';
}

function DocRing({ done, total }: { done: number; total: number }) {
  const r = 46;
  const c = 2 * Math.PI * r;
  const ok = done === total;
  return (
    <div className="relative size-28 flex-none">
      <svg viewBox="0 0 112 112" className="size-28" aria-hidden="true">
        <circle cx="56" cy="56" r={r} fill="none" stroke="var(--running-track)" strokeWidth="10" />
        <circle
          cx="56"
          cy="56"
          r={r}
          fill="none"
          stroke={ok ? 'var(--running-bar)' : 'var(--destructive)'}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - done / Math.max(total, 1))}
          transform="rotate(-90 56 56)"
        />
      </svg>
      <span className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-heading text-title font-title tabular-nums">
          {done}/{total}
        </span>
        <span className="text-caption text-content-secondary">in sync</span>
      </span>
    </div>
  );
}

function DocSwatch({ value, kind }: { value: string; kind: 'color' | 'length' }) {
  if (kind === 'length')
    return (
      <span
        className="size-4 flex-none border-t-[1.5px] border-l-[1.5px] border-content-secondary"
        style={{ borderTopLeftRadius: `min(${value}, 12px)` }}
      />
    );
  return (
    <span
      className="size-4 flex-none rounded-(--radius-mark) ring-1 ring-foreground/10"
      style={{ background: value }}
    />
  );
}

export function DocCheckSection({ theme }: { theme: GalleryTheme }) {
  const { checks, unmapped, failed } = runDocCheck(theme);
  const [showAll, setShowAll] = useState(false);
  const failedKeys = new Set(failed.map((f) => f.key));
  const groups = DOC_GROUPS.map(([name]) => {
    const members = checks.filter((c) => docGroup(c.key) === name);
    return {
      name,
      total: members.length,
      ok: members.filter((c) => !failedKeys.has(c.key)).length,
    };
  }).filter((g) => g.total > 0);
  const colorChecks = checks.filter((c) => c.kind === 'color');
  const cornerChecks = checks.filter((c) => c.kind === 'length');
  const okCount = checks.length - failed.length;
  const summary = [
    ['Theme', theme === 'dark' ? 'Dark' : 'Light'],
    [
      'Colors',
      `${colorChecks.filter((c) => !failedKeys.has(c.key)).length} of ${colorChecks.length}`,
    ],
    [
      'Corners',
      `${cornerChecks.filter((c) => !failedKeys.has(c.key)).length} of ${cornerChecks.length}`,
    ],
  ];
  return (
    <Section
      id="doc-check"
      title="Doc check"
      lede="Every value in the DESIGN.md frontmatter, compared with what the current theme renders. Switch themes to check the other side."
    >
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[18rem_1fr]">
        <div className="flex flex-col gap-4 rounded-(--radius-card) bg-card p-5 shadow-(--e1)">
          <DocRing done={okCount} total={checks.length} />
          <div>
            <h3 className="m-0 font-heading text-title font-title">
              {failed.length === 0 ? 'In sync' : `${failed.length} drifted`}
            </h3>
            <p className="m-0 mt-1 text-ui text-content-secondary">
              {failed.length === 0
                ? 'DESIGN.md and the code agree on every value.'
                : 'These tokens no longer match DESIGN.md.'}
            </p>
          </div>
          <dl className="m-0 grid gap-2 text-ui">
            {summary.map(([k, v]) => (
              <div key={k} className="flex justify-between">
                <dt className="text-content-secondary">{k}</dt>
                <dd className="m-0 tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="rounded-(--radius-card) bg-card shadow-(--e1)">
          <h3 className="m-0 px-5 pt-4 pb-2 text-ui font-semibold">Needs attention</h3>
          <div className="px-2 pb-2">
            {failed.length === 0 ? (
              <p className="m-0 px-3 py-2 text-ui text-content-secondary">Nothing drifted.</p>
            ) : (
              failed.map((f) => (
                <div
                  key={f.key}
                  className="grid grid-cols-[1.2fr_1fr_1fr] items-center gap-3 rounded-(--radius-control) bg-danger-soft px-3 py-2.5"
                >
                  <span className="font-mono text-code font-medium">{f.key}</span>
                  <span className="flex items-center gap-2">
                    <DocSwatch value={f.expected} kind={f.kind} />
                    <span className="flex flex-col">
                      <span className="text-caption text-content-secondary">DESIGN.md</span>
                      <span className="font-mono text-code">{f.expected}</span>
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <DocSwatch value={f.got} kind={f.kind} />
                    <span className="flex flex-col">
                      <span className="text-caption text-content-secondary">Rendered</span>
                      <span className="font-mono text-code text-destructive">{f.got}</span>
                    </span>
                  </span>
                </div>
              ))
            )}
          </div>
          <h3 className="m-0 px-5 pt-3 pb-2 text-ui font-semibold">In sync</h3>
          <div className="flex flex-wrap gap-1.5 px-5 pb-4">
            {groups.map((g) => (
              <span
                key={g.name}
                className={cn(
                  'rounded-full px-2.5 py-0.5 text-ui font-medium',
                  g.ok === g.total
                    ? 'bg-secondary text-content-secondary'
                    : 'bg-danger-soft text-destructive',
                )}
              >
                {g.name} {g.ok}/{g.total}
              </span>
            ))}
          </div>
          {unmapped.length > 0 && (
            <p className="m-0 px-5 pb-4 text-ui text-content-secondary">
              In DESIGN.md but not a token in code: {unmapped.join(', ')}.
            </p>
          )}
          <div className="border-t border-border p-2">
            <Button
              variant="ghost"
              aria-expanded={showAll}
              onClick={() => setShowAll((v) => !v)}
              className="w-full justify-start px-3 text-ui text-content-secondary aria-expanded:bg-transparent"
            >
              {showAll ? 'Hide values' : `Show all ${checks.length} values`}
            </Button>
          </div>
          {showAll && (
            <div className="divide-y divide-border-subtle border-t border-border">
              {checks.map((c) => (
                <div
                  key={c.key}
                  className="grid grid-cols-[1.2fr_1fr_auto] items-center gap-3 px-5 py-2"
                >
                  <span className="flex items-center gap-2 text-ui">
                    <DocSwatch value={c.expected} kind={c.kind} />
                    {c.key}
                  </span>
                  <span className="font-mono text-code text-content-secondary">{c.expected}</span>
                  <span
                    className={cn(
                      'text-ui font-medium',
                      failedKeys.has(c.key) ? 'text-destructive' : 'text-running-text',
                    )}
                  >
                    {failedKeys.has(c.key) ? 'Drifted' : 'Match'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Section>
  );
}
