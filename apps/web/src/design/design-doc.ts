export type FrontmatterValue = string | string[];
export type Frontmatter = Record<string, Record<string, FrontmatterValue>>;
export type GalleryTheme = 'dark' | 'light';

export interface DocCheck {
  key: string;
  expected: string;
  cssExpr: string;
  kind: 'color' | 'length';
}

export const COLOR_VARS: Record<string, string> = {
  canvas: '--canvas',
  sheet: '--background',
  card: '--card',
  popover: '--popover',
  select: '--select-fill',
  hover: '--sidebar-hover',
  divider: '--border-subtle',
  line: '--border',
  field: '--border-strong',
  ink: '--foreground',
  'ink-2': '--text-secondary',
  'ink-3': '--text-faint',
  icon: '--icon',
  primary: '--primary',
  'on-primary': '--primary-foreground',
  focus: '--focus-ring',
  link: '--chat-link',
  danger: '--destructive',
  attention: '--card-button',
  'attention-text': '--accent-text',
  'on-attention': '--text-on-accent',
  'attention-hover': '--accent-hover',
  'count-badge': '--count-badge',
  'count-badge-ink': '--count-badge-ink',
  'menu-hover': '--menu-hover',
  'menu-press': '--menu-press',
  backdrop: '--dialog-backdrop',
  running: '--running',
  'running-text': '--running-text',
  'running-bar': '--running-bar',
  'running-track': '--running-track',
  'pebble-waiting': '--pebble-waiting',
  'pebble-review': '--pebble-review',
  'pebble-working': '--pebble-working',
  'pebble-idle': '--pebble-idle',
  'pebble-resolved': '--pebble-resolved',
  'danger-line': '--danger-line',
  'tint-working': '--tint-working',
  'tint-working-soft': '--tint-working-soft',
  'tint-working-ink': '--tint-working-ink',
  'tint-wait': '--tint-wait',
  'tint-wait-soft': '--tint-wait-soft',
  'tint-wait-ink': '--tint-wait-ink',
  'tint-quiet': '--tint-quiet',
  'tint-quiet-soft': '--tint-quiet-soft',
  'tint-quiet-ink': '--tint-quiet-ink',
  'tint-fail': '--tint-fail',
  'tint-fail-soft': '--tint-fail-soft',
  'tint-fail-ink': '--tint-fail-ink',
};

export const RADIUS_EXPRS: Record<string, string> = {
  compact: 'var(--cds-radius-md)',
  tile: 'var(--radius-tile)',
  field: 'var(--radius-md)',
  control: 'var(--radius-control)',
  plate: 'var(--radius-plate)',
  'menu-item': 'var(--radius-menu-item)',
  sheet: 'var(--radius-sheet)',
  dialog: 'var(--edge-radius)',
  button: 'var(--radius-button)',
  menu: 'var(--radius-popover)',
  bubble: 'var(--radius-bubble)',
  card: 'var(--radius-card)',
  composer: 'var(--radius-composer)',
};

const SECTION_RE = /^([\w-]+):\s*$/;
const ENTRY_INDENT_RE = /^ {2}\S/;
const ENTRY_RE = /^\s*([\w-]+):\s*(\[[^\]]*\]|'[^']*'|"[^"]*"|[^#\s][^#]*)$/;
const QUOTED_RE = /^(['"])(.*)\1$/;

export function parseFrontmatter(markdown: string): Frontmatter {
  const block = markdown.split(/^---\r?$/m)[1] ?? '';
  const out: Frontmatter = {};
  let section: Record<string, FrontmatterValue> | null = null;
  for (const line of block.split(/\r?\n/)) {
    const head = SECTION_RE.exec(line);
    if (head?.[1] != null) {
      section = {};
      out[head[1]] = section;
      continue;
    }
    const body = line.replace(/(?<!\s)\s+#[\s\S]*$/, '');
    if (section == null || !ENTRY_INDENT_RE.test(body)) continue;
    for (const segment of body.split(';')) {
      const entry = ENTRY_RE.exec(segment.trimEnd());
      if (entry?.[1] == null || entry[2] == null) continue;
      const raw = entry[2];
      section[entry[1]] = raw.startsWith('[')
        ? [...raw.matchAll(/(['"])([^'"]+)\1/g)].flatMap((m) => (m[2] == null ? [] : [m[2]]))
        : raw.replace(QUOTED_RE, '$2');
    }
  }
  return out;
}

export function docChecks(
  doc: Frontmatter,
  theme: GalleryTheme,
): { checks: DocCheck[]; unmapped: string[] } {
  const colors = doc[theme === 'light' ? 'colors' : 'colors-dark'] ?? {};
  const checks: DocCheck[] = [];
  const unmapped: string[] = [];
  for (const [key, value] of Object.entries(colors)) {
    if (Array.isArray(value)) {
      unmapped.push(key);
      continue;
    }
    const cssVar = COLOR_VARS[key];
    if (cssVar == null) {
      unmapped.push(key);
      continue;
    }
    checks.push({ key, expected: value, cssExpr: `var(${cssVar})`, kind: 'color' });
  }
  for (const [key, value] of Object.entries(doc.rounded ?? {})) {
    const cssExpr = RADIUS_EXPRS[key];
    if (cssExpr == null || Array.isArray(value)) continue;
    checks.push({ key: `rounded.${key}`, expected: value, cssExpr, kind: 'length' });
  }
  return { checks, unmapped };
}
