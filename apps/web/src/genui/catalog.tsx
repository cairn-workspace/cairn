/**
 * The GenUI component catalog: every tag an agent may emit maps to a host
 * renderer built from Cairn's UI primitives and semantic tokens. Anything not
 * registered here does not exist for the model — the catalog is the contract.
 */
import { Slider as SliderPrimitive } from '@base-ui/react/slider';
import { cn } from 'cn';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  CircleX,
  Clock,
  Code,
  Copy,
  Download,
  ExternalLink,
  File,
  FileText,
  Folder,
  Globe,
  HelpCircle,
  Info,
  Link,
  Loader2,
  type LucideIcon,
  Mail,
  MessageSquare,
  Minus,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Square,
  Star,
  Terminal,
  Trash2,
  Upload,
  User,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import dynamicIconImports from 'lucide-react/dynamicIconImports.mjs';
import {
  type ComponentType,
  createElement,
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  type SVGProps,
  useId,
} from 'react';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Card } from '../components/ui/card.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { Separator } from '../components/ui/separator.js';
import { Switch } from '../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { useI18n } from '../i18n/provider.js';

export type GenuiProps = Record<string, unknown> & { children?: ReactNode };
export type GenuiRenderer = (props: GenuiProps) => ReactNode;

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' ? v : fallback);
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);
const fn =
  (v: unknown) =>
  (...args: unknown[]) =>
    typeof v === 'function' ? (v as (...a: unknown[]) => unknown)(...args) : undefined;

type DynamicIconName = keyof typeof dynamicIconImports;
type ResolvedIcon = ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;

const SYNC_ICONS: Record<string, LucideIcon> = {
  'alert-circle': AlertCircle,
  'alert-triangle': AlertTriangle,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  'arrow-up': ArrowUp,
  bell: Bell,
  calendar: Calendar,
  check: Check,
  'check-circle-2': CheckCircle2,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevron-up': ChevronUp,
  'circle-check': CircleCheck,
  'circle-x': CircleX,
  clock: Clock,
  code: Code,
  copy: Copy,
  download: Download,
  'external-link': ExternalLink,
  file: File,
  'file-text': FileText,
  folder: Folder,
  globe: Globe,
  'help-circle': HelpCircle,
  info: Info,
  link: Link,
  'loader-2': Loader2,
  mail: Mail,
  'message-square': MessageSquare,
  minus: Minus,
  play: Play,
  plus: Plus,
  'refresh-cw': RefreshCw,
  search: Search,
  settings: Settings,
  sparkles: Sparkles,
  square: Square,
  star: Star,
  terminal: Terminal,
  'trash-2': Trash2,
  upload: Upload,
  user: User,
  wrench: Wrench,
  x: X,
  zap: Zap,
};

const lazyIconCache = new Map<string, ResolvedIcon>();

function candidateKeys(name: string): string[] {
  const normalized = name.trim().toLowerCase();
  const keys = [normalized];
  const parts = normalized.split('-');
  if (parts.length >= 2) {
    keys.push([...parts.slice(1), parts[0]].join('-'));
    keys.push([parts[parts.length - 1], ...parts.slice(0, -1)].join('-'));
  }
  return keys;
}

// lucide-react 1.x dropped deprecated aliases like `x-circle` (now `circle-x`);
// models still write the old kebab names, so retry with rotated segments.
export function resolveIcon(name: string): ResolvedIcon | undefined {
  const keys = candidateKeys(name);
  for (const key of keys) {
    const sync = SYNC_ICONS[key];
    if (sync) return sync;
  }
  for (const key of keys) {
    if (!Object.hasOwn(dynamicIconImports, key)) continue;
    const cached = lazyIconCache.get(key);
    if (cached) return cached;
    const loader = dynamicIconImports[key as DynamicIconName];
    const LazyIcon = lazy(loader);
    lazyIconCache.set(key, LazyIcon);
    return LazyIcon;
  }
  return undefined;
}

/* `Mock`: nested JSX layout -> 2-pass flex coordinates -> theme-adaptive currentColor SVG. */
const FILL: Record<string, { op: number; dash?: boolean; strokeOp?: number }> = {
  deep: { op: 0.35 },
  mid: { op: 0.2 },
  band: { op: 0.12 },
  soft: { op: 0.07 },
  faint: { op: 0.04, dash: true, strokeOp: 0.3 },
};

type MockDir = 'col' | 'row' | 'cell' | 'box' | 'lines';
const mockTag = (dir: MockDir): GenuiRenderer => {
  const c = (props: GenuiProps) => createElement(`m:${dir}` as 'div', props);
  (c as { genuiMock?: MockDir }).genuiMock = dir;
  return c;
};

function GenuiMock({ children, w, h, pad, gap, 'aria-label': ariaLabel }: GenuiProps) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const P = num(pad, 4);
  const autoH = typeof h !== 'number';
  type Node = { dir: MockDir; props: Record<string, unknown>; kids: Node[] };
  const collect = (input: unknown): Node[] => {
    if (!input || typeof input !== 'object') return [];
    if (Array.isArray(input)) return input.flatMap(collect);
    const e = input as { type?: unknown; props?: Record<string, unknown> };
    if (e.type === Fragment) return collect(e.props?.children);
    const t = e.type;
    const dir =
      typeof t === 'function'
        ? (t as { genuiMock?: MockDir }).genuiMock
        : t === 'm:col'
          ? 'col'
          : t === 'm:row'
            ? 'row'
            : t === 'm:cell'
              ? 'cell'
              : t === 'm:box'
                ? 'box'
                : t === 'm:lines'
                  ? 'lines'
                  : undefined;
    if (!dir) return [];
    return [{ dir, props: e.props ?? {}, kids: collect(e.props?.children) }];
  };
  const rawRoots = collect(children);
  const roots: Node[] =
    rawRoots.length > 1
      ? [{ dir: 'col', props: { pad: 0, gap: num(gap, 2) }, kids: rawRoots }]
      : rawRoots;

  const measureHeight = (node: Node): number => {
    const p = node.props;
    const explicit = num(p.h, 0);
    if (explicit > 0) return explicit;
    if (node.dir === 'box') return str(p.hint) ? 62 : str(p.sub) ? 46 : 30;
    if (node.dir === 'cell') return 28;
    if (node.dir === 'lines') {
      const lp = num(p.pad, 6);
      const bar = num(p.size, 7);
      const count = Math.max(1, num(p.count, 3));
      return lp * 2 + count * bar + Math.max(0, count - 1) * 6;
    }
    const inset = num(p.pad, 1);
    if (node.dir === 'row') {
      return inset * 2 + Math.max(28, ...node.kids.map(measureHeight));
    }
    if (node.kids.length === 0) return 28;
    const cg = num(p.gap, 1);
    const hasExplicitFlex = node.kids.some(
      (k) => num(k.props.h, 0) <= 0 && typeof k.props.flex === 'number',
    );
    let content = 0;
    if (hasExplicitFlex) {
      let fixedSum = 0;
      let flexTotal = 0;
      let unit = 0;
      for (const k of node.kids) {
        const fh = num(k.props.h, 0);
        if (fh > 0) {
          fixedSum += fh;
        } else {
          const f = Math.max(0, num(k.props.flex, 1));
          flexTotal += f;
          if (f > 0) unit = Math.max(unit, measureHeight(k) / f);
        }
      }
      content = fixedSum + unit * flexTotal;
    } else {
      content = node.kids.reduce((s, k) => s + measureHeight(k), 0);
    }
    return inset * 2 + content + cg * (node.kids.length - 1);
  };

  const W = typeof w === 'number' ? w : 480;
  const firstRoot = roots[0];
  const H = !autoH ? h : firstRoot ? Math.ceil(P * 2 + measureHeight(firstRoot)) : 132;

  const q = (n: number) => Math.round(n * 2) / 2;
  const rects: { x: number; y: number; w: number; h: number; tone: string; rx: number }[] = [];
  const texts: { x: number; y: number; s: number; w: number; t: string; clip: number }[] = [];

  const layout = (node: Node, x: number, y: number, lw: number, lh: number): void => {
    const p = node.props;
    const nodeGap = num(p.gap, 1);
    const inset = num(p.pad, 1);
    const kids = node.kids;
    if (node.dir === 'col' || node.dir === 'row') {
      if (kids.length === 0) return;
      const main = node.dir === 'col' ? 'h' : 'w';
      const ix = x + inset;
      const iy = y + inset;
      const iw = Math.max(0, lw - inset * 2);
      const ih = Math.max(0, lh - inset * 2);
      const inner = node.dir === 'col' ? ih : iw;
      const avail = Math.max(0, inner - nodeGap * Math.max(0, kids.length - 1));
      const total = kids.reduce((s, k) => s + Math.max(0, num(k.props[main], 0)), 0);
      const useIntrinsicWeights =
        autoH &&
        node.dir === 'col' &&
        !kids.some((k) => num(k.props.h, 0) <= 0 && typeof k.props.flex === 'number');
      const weightOf = (k: Node) =>
        num(k.props[main], 0) > 0
          ? 0
          : useIntrinsicWeights
            ? measureHeight(k)
            : Math.max(0, num(k.props.flex, 1));
      const flexSum = kids.reduce((s, k) => s + weightOf(k), 0);
      const normalizeFixed = (kids.length > 1 && flexSum === 0 && total > 0) || total > avail;
      const free = Math.max(0, avail - total);
      let cur = node.dir === 'col' ? iy : ix;
      for (const k of kids) {
        const fixed = Math.max(0, num(k.props[main], 0));
        const share = normalizeFixed
          ? total > 0
            ? avail * (fixed / total)
            : 0
          : fixed > 0
            ? fixed
            : free * (weightOf(k) / Math.max(1, flexSum));
        if (node.dir === 'col') {
          layout(k, ix, cur, iw, share);
          cur += share + nodeGap;
        } else {
          layout(k, cur, iy, share, ih);
          cur += share + nodeGap;
        }
      }
      return;
    }
    if (node.dir === 'lines') {
      const count = Math.max(1, num(p.count, Math.floor((lh + 6) / 16)));
      const lp = num(p.pad, 6);
      const bar = num(p.size, 7);
      const lineGap = count > 1 ? Math.min(10, (lh - lp * 2 - bar) / (count - 1) - bar) : 0;
      let ly = y + lp;
      for (let i = 0; i < count; i++) {
        const bw = i === count - 1 && p.lastShort !== false ? lw * 0.62 : lw;
        rects.push({
          x: q(x + lp),
          y: q(ly),
          w: q(Math.max(8, lw - lp * 2) * (bw === lw ? 1 : 0.62)),
          h: bar,
          tone: 'soft',
          rx: Math.min(3, bar / 2),
        });
        ly += bar + lineGap;
      }
      return;
    }
    rects.push({
      x: q(x),
      y: q(y),
      w: q(lw),
      h: q(lh),
      tone: str(p.tone, 'mid'),
      rx: Math.min(4, lw / 2, lh / 2),
    });
    const cellLabel = node.dir === 'cell' ? str(p.label) : '';
    if (node.dir === 'cell' && cellLabel) {
      const fs = lh >= 26 ? 10 : 8;
      texts.push({
        x: x + lw / 2,
        y: y + lh / 2 + fs * 0.35,
        s: fs,
        w: 500,
        t: cellLabel,
        clip: rects.length - 1,
      });
    }
    if (node.dir === 'box') {
      const clip = rects.length - 1;
      const cx = x + lw / 2;
      const cy = y + lh / 2;
      const label = str(p.label);
      const sub = str(p.sub);
      const hint = str(p.hint);
      // Keep a line only when it still fits: a 12/9/8px slot needs ~1.7·s of box.
      const room = Math.max(0, lh - 6);
      const fs = room >= 30 ? 12 : room >= 18 ? 10 : 8;
      const want = [
        label && { t: label, s: fs, b: 600, need: fs * 1.7 },
        sub && { t: sub, s: 9, need: 15 },
        hint && { t: hint, s: 8, need: 13 },
      ].filter(Boolean) as { t: string; s: number; b?: number; need: number }[];
      let used = 0;
      const lines = want.filter((l) => {
        used += l.need;
        return used <= room;
      });
      const slots = lines.map((l) => l.s * 1.4);
      const blockH = slots.reduce((a, b) => a + b, 0);
      let ty = cy - blockH / 2;
      lines.forEach((l, i) => {
        const slot = slots[i] ?? 0;
        texts.push({
          x: cx,
          y: Math.round((ty + slot / 2 + l.s * 0.35) * 10) / 10,
          s: l.s,
          w: l.b ?? 400,
          t: l.t,
          clip,
        });
        ty += slot;
      });
    }
  };
  for (const r of roots) layout(r, P, P, W - P * 2, H - P * 2);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      width="100%"
      fill="currentColor"
      className="block max-w-full text-muted-foreground"
      role="img"
      aria-label={str(ariaLabel, t('线框图'))}
    >
      <rect
        x={P}
        y={P}
        width={W - P * 2}
        height={H - P * 2}
        rx={5}
        stroke="currentColor"
        strokeOpacity={0.35}
        fill="none"
      />
      <defs>
        {rects.map((r, i) => (
          <clipPath key={i} id={`${uid}c${i}`}>
            <rect x={r.x} y={r.y} width={Math.max(0, r.w)} height={Math.max(0, r.h)} rx={r.rx} />
          </clipPath>
        ))}
      </defs>
      {rects.map((r, i) => {
        const t = FILL[r.tone] ?? FILL.mid ?? { op: 0.2 };
        return (
          <rect
            key={i}
            x={r.x}
            y={r.y}
            width={Math.max(0, r.w)}
            height={Math.max(0, r.h)}
            rx={r.rx}
            fill="currentColor"
            fillOpacity={t.op}
            stroke={t.strokeOp ? 'currentColor' : undefined}
            strokeOpacity={t.strokeOp}
            strokeDasharray={t.dash ? '4 3' : undefined}
          />
        );
      })}
      {texts.map((t, i) => (
        <text
          key={i}
          x={t.x}
          y={t.y}
          textAnchor="middle"
          fontSize={t.s}
          fontWeight={t.w}
          fill="currentColor"
          className="text-foreground"
          clipPath={`url(#${uid}c${t.clip})`}
        >
          {t.t}
        </text>
      ))}
    </svg>
  );
}

function GenuiTabs({ items, value, onValueChange, variant, children }: GenuiProps) {
  const options = Array.isArray(items)
    ? items.map((item) =>
        typeof item === 'object' && item !== null
          ? {
              value: String((item as { value?: unknown }).value ?? ''),
              label: String(
                (item as { label?: unknown }).label ?? (item as { value?: unknown }).value ?? '',
              ),
            }
          : { value: String(item), label: String(item) },
      )
    : [];
  const current = str(value) || options[0]?.value || '';
  const listVariant = str(variant) === 'line' ? 'line' : 'default';
  return (
    <Tabs
      value={current}
      onValueChange={(next) => {
        if (typeof next === 'string' || typeof next === 'number') {
          fn(onValueChange)(String(next));
        }
      }}
    >
      <TabsList variant={listVariant}>
        {options.map((opt) => (
          <TabsTrigger key={opt.value} value={opt.value}>
            {opt.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {children}
    </Tabs>
  );
}

function GenuiSlider({ value, onChange, min, max, step, disabled }: GenuiProps) {
  const current = num(value);
  return (
    <div className="flex flex-1 items-center gap-2">
      <SliderPrimitive.Root
        value={current}
        min={num(min)}
        max={num(max, 100)}
        step={num(step, 1)}
        disabled={bool(disabled)}
        onValueChange={(next) => {
          const resolved = Array.isArray(next) ? next[0] : next;
          if (typeof resolved === 'number') fn(onChange)(resolved);
        }}
        className="relative flex flex-1 touch-none items-center select-none data-disabled:opacity-50"
      >
        <SliderPrimitive.Control className="flex w-full items-center py-1.5">
          <SliderPrimitive.Track className="relative h-1.5 w-full grow rounded-full bg-secondary">
            <SliderPrimitive.Indicator className="absolute h-full rounded-full bg-primary" />
            <SliderPrimitive.Thumb
              aria-valuetext={String(current)}
              className="block size-4 cursor-grab rounded-full border-2 border-primary bg-card shadow-(--e1) outline-none active:cursor-grabbing focus-visible:ring-3 focus-visible:ring-ring/50"
            />
          </SliderPrimitive.Track>
        </SliderPrimitive.Control>
      </SliderPrimitive.Root>
      <span className="text-xs text-muted-foreground tabular-nums">{String(current)}</span>
    </div>
  );
}

function GenuiSelect({ items, value, onValueChange, placeholder, disabled }: GenuiProps) {
  const { t } = useI18n();
  const options = Array.isArray(items)
    ? items.map((item) =>
        typeof item === 'object' && item !== null
          ? {
              value: String((item as { value?: unknown }).value ?? ''),
              label: String(
                (item as { label?: unknown }).label ?? (item as { value?: unknown }).value ?? '',
              ),
            }
          : { value: String(item), label: String(item) },
      )
    : [];
  return (
    <Select
      items={options}
      value={str(value)}
      onValueChange={(v) => fn(onValueChange)(v)}
      disabled={bool(disabled)}
    >
      <SelectTrigger size="sm" aria-label={str(placeholder, t('选择'))}>
        <SelectValue placeholder={str(placeholder)} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const BADGE_TONE_CLS: Record<string, { variant: 'secondary' | 'destructive'; className?: string }> =
  {
    neutral: { variant: 'secondary', className: 'bg-(--tint-quiet) text-(--tint-quiet-ink)' },
    success: { variant: 'secondary', className: 'text-(--running-text)' },
    warning: { variant: 'secondary', className: 'bg-(--tint-wait) text-(--tint-wait-ink)' },
    danger: { variant: 'destructive' },
    running: { variant: 'secondary', className: 'bg-(--tint-working) text-(--tint-working-ink)' },
  };

const BUTTON_VARIANT_MAP: Record<
  string,
  'primary' | 'secondary' | 'ghost' | 'destructive' | 'link'
> = {
  primary: 'primary',
  default: 'primary',
  secondary: 'secondary',
  ghost: 'ghost',
  destructive: 'destructive',
  link: 'link',
  outline: 'secondary',
};

const BUTTON_SIZE_MAP: Record<string, 'xs' | 'sm' | 'default' | 'lg'> = {
  mini: 'xs',
  xs: 'xs',
  small: 'sm',
  sm: 'sm',
  medium: 'default',
  default: 'default',
  large: 'lg',
  lg: 'lg',
};

/**
 * The SVG family: a fixed element set behind a paint/geometry attribute
 * whitelist. An unlisted attribute is dropped, never forwarded — so `href`,
 * `style`, event handlers, embedded HTML (`foreignObject`) and animation
 * elements have no path to the DOM.
 */
const SVG_PAINT: ReadonlySet<string> = new Set([
  'color',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'opacity',
  'transform',
  'vector-effect',
]);
const SVG_ROOT: ReadonlySet<string> = new Set([
  ...SVG_PAINT,
  'viewBox',
  'view-box',
  'preserveAspectRatio',
  'preserve-aspect-ratio',
  'width',
  'height',
  'role',
  'aria-label',
  'aria-hidden',
]);
const SVG_TEXT: ReadonlySet<string> = new Set([
  ...SVG_PAINT,
  'x',
  'y',
  'dx',
  'dy',
  'rotate',
  'text-anchor',
  'font-size',
  'font-weight',
  'font-style',
  'font-family',
  'letter-spacing',
]);

/** `aria-*` keeps kebab case; other attributes camelize for React. */
const camelAttr = (name: string) =>
  name.startsWith('aria-') ? name : name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

function pickSvgProps(
  props: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    if (!allowed.has(name)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
      continue;
    picked[camelAttr(name)] = value;
  }
  return picked;
}

type SvgTag =
  | 'svg'
  | 'g'
  | 'rect'
  | 'circle'
  | 'ellipse'
  | 'line'
  | 'polyline'
  | 'polygon'
  | 'path'
  | 'text'
  | 'tspan';

function svgElement(tag: SvgTag, allowed: ReadonlySet<string>): GenuiRenderer {
  return ({ children, ...rest }) =>
    createElement(tag as 'svg', pickSvgProps(rest, allowed) as SVGProps<SVGSVGElement>, children);
}

const svgRect = new Set([...SVG_PAINT, 'x', 'y', 'width', 'height', 'rx', 'ry']);
const svgCircle = new Set([...SVG_PAINT, 'cx', 'cy', 'r']);
const svgEllipse = new Set([...SVG_PAINT, 'cx', 'cy', 'rx', 'ry']);
const svgLine = new Set([...SVG_PAINT, 'x1', 'y1', 'x2', 'y2']);
const svgPoints = new Set([...SVG_PAINT, 'points']);
const svgPath = new Set([...SVG_PAINT, 'd']);

export const GENUI_CATALOG: Record<string, GenuiRenderer> = {
  Card: ({ children }) => (
    <Card size="sm" className="px-3.5">
      {children}
    </Card>
  ),
  Row: ({ children, gap }) => (
    <div
      className="flex flex-row flex-wrap items-center gap-2"
      style={typeof gap === 'number' ? { gap } : undefined}
    >
      {children}
    </div>
  ),
  Column: ({ children, gap }) => (
    <div className="flex flex-col gap-2" style={typeof gap === 'number' ? { gap } : undefined}>
      {children}
    </div>
  ),
  Divider: () => <Separator />,
  Spacer: ({ size }) => (
    <span className="flex-1" style={{ minWidth: num(size), minHeight: num(size) }} />
  ),
  Text: ({ children, muted, size }) => (
    <p
      className={cn(
        'm-0 whitespace-pre-wrap leading-5.5',
        bool(muted) ? 'text-muted-foreground' : 'text-foreground',
      )}
      style={size === undefined ? undefined : { fontSize: num(size) }}
    >
      {children}
    </p>
  ),
  Heading: ({ children, level }) => {
    const Tag = `h${Math.min(Math.max(num(level, 3), 1), 6)}` as 'h3';
    return <Tag className="m-0 font-semibold leading-snug text-foreground">{children}</Tag>;
  },
  Badge: ({ children, tone }) => {
    const entry = BADGE_TONE_CLS[str(tone, 'neutral')] ?? {
      variant: 'secondary' as const,
      className: 'bg-(--tint-quiet) text-(--tint-quiet-ink)',
    };
    return (
      <Badge variant={entry.variant} className={entry.className} data-tone={str(tone, 'neutral')}>
        {children}
      </Badge>
    );
  },
  Icon: ({ name, size, color }) => {
    const Icon = resolveIcon(str(name));
    const px = num(size, 14);
    const tone = str(color);
    const toneCls =
      tone === 'danger' || tone === 'destructive'
        ? 'text-destructive'
        : tone === 'success'
          ? 'text-(--running-text)'
          : tone === 'warning'
            ? 'text-(--waiting-ink)'
            : tone === 'accent'
              ? 'text-(--chat-link)'
              : tone === 'running'
                ? 'text-running'
                : 'text-muted-foreground';
    return Icon ? (
      <span className={cn('inline-flex shrink-0 align-[-0.125em]', toneCls)}>
        <Suspense fallback={<span className="inline-block" style={{ width: px, height: px }} />}>
          <Icon size={px} aria-hidden />
        </Suspense>
      </span>
    ) : null;
  },
  Button: ({ children, onClick, variant, size, disabled }) => (
    <Button
      variant={BUTTON_VARIANT_MAP[str(variant, 'secondary')] ?? 'secondary'}
      size={BUTTON_SIZE_MAP[str(size, 'medium')] ?? 'default'}
      disabled={bool(disabled)}
      onClick={() => fn(onClick)()}
    >
      {children}
    </Button>
  ),
  Input: ({ value, onValueChange, placeholder, disabled }) => (
    <Input
      value={str(value)}
      placeholder={str(placeholder)}
      disabled={bool(disabled)}
      onChange={(e) => fn(onValueChange)(e.target.value)}
    />
  ),
  Checkbox: ({ checked, onCheckedChange, disabled }) => (
    <Checkbox
      checked={bool(checked)}
      disabled={bool(disabled)}
      onCheckedChange={(v) => fn(onCheckedChange)(v)}
    />
  ),
  Switch: ({ checked, onCheckedChange, disabled }) => (
    <Switch
      checked={bool(checked)}
      disabled={bool(disabled)}
      onCheckedChange={(v) => fn(onCheckedChange)(v)}
    />
  ),
  Tabs: (props) => <GenuiTabs {...props} />,
  Select: (props) => <GenuiSelect {...props} />,
  Slider: (props) => <GenuiSlider {...props} />,
  Mock: (props) => <GenuiMock {...props} />,
  'Mock:Col': mockTag('col'),
  'Mock:Row': mockTag('row'),
  'Mock:Cell': mockTag('cell'),
  'Mock:Box': mockTag('box'),
  'Mock:Lines': mockTag('lines'),
  svg: ({ children, ...rest }) => (
    // biome-ignore lint/a11y/noSvgWithoutTitle: aria-label and role are forwarded via pickSvgProps when provided by the surface
    <svg
      fill="currentColor"
      className="block max-w-full"
      {...(pickSvgProps(rest, SVG_ROOT) as SVGProps<SVGSVGElement>)}
    >
      {children}
    </svg>
  ),
  g: svgElement('g', SVG_PAINT),
  rect: svgElement('rect', svgRect),
  circle: svgElement('circle', svgCircle),
  ellipse: svgElement('ellipse', svgEllipse),
  line: svgElement('line', svgLine),
  polyline: svgElement('polyline', svgPoints),
  polygon: svgElement('polygon', svgPoints),
  path: svgElement('path', svgPath),
  'svg:text': svgElement('text', SVG_TEXT),
  'svg:tspan': svgElement('tspan', SVG_TEXT),
};

/**
 * Tags allowed outside a `genui` fence as inline markdown elements. They are
 * leaf, presentational, and take literal props only — no state, no events.
 */
export const GENUI_INLINE_TAGS: ReadonlySet<string> = new Set(['Icon', 'Badge']);
