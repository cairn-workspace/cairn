import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const SHARED = new Set(['src/ui/surface-tokens.ts', 'src/ui/floating-primitives.tsx']);
const HAND_DRAWN = [
  ['shadow', /(?<![\w-])shadow-(?:xs|sm|md|lg|xl|2xl)\b/],
  ['glass', /\bglassEffect\b/],
  ['backdrop blur', /\bbackdropFilter\b/],
  ['popup window', /kind="popup"/],
  ['press scale', /\bactive:scale-/],
  ['copy button', /<Icon\b[^>]*name="copy"/],
];

function violations(source) {
  return HAND_DRAWN.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
}

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || entry.name === 'target') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
  });
}

test('shadow, glass, popup windows, press effects and copy buttons come from the shared nsh surfaces', () => {
  const files = sources(APP);
  assert.ok(files.length > 20);
  const found = files
    .map((path) => [relative(APP, path), violations(readFileSync(path, 'utf8'))])
    .filter(([path, names]) => !SHARED.has(path) && names.length > 0);
  assert.deepEqual(found, []);
});

test('the composer keeps its glass and nothing opaque sits behind it', () => {
  const pane = readFileSync(join(APP, 'src/features/conversation/ConversationPane.tsx'), 'utf8');
  const shell = readFileSync(
    join(APP, 'src/features/conversation/SharedComposerShell.tsx'),
    'utf8',
  );
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  assert.match(
    tokens,
    /const GLASS: ViewStyle = (?:isMac|hasGlass)\s*\? \{ glassEffect: "regular interactive", backdropFilter: BEHIND_GLASS/,
  );
  assert.match(shell, /<FloatingSurface[\s\S]*?preset="composer"/);
  assert.doesNotMatch(pane, /overPage/);
  const dock = pane.slice(pane.indexOf('followDock('), pane.indexOf('testID="composer-bar"'));
  assert.ok(dock.length > 0);
  assert.match(dock, /<SharedComposerShell\b/);
  assert.doesNotMatch(dock.slice(0, dock.indexOf('>') + 400), /bg-background/);
});

test('every floating surface shares the composer glass, with no fill under it', () => {
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  const presets = tokens.slice(tokens.indexOf('export const SURFACE_PRESETS'));
  for (const name of [
    'popover',
    'palette',
    'notice',
    'pill',
    'menu',
    'composer',
    'question',
    'sheet',
    'tooltip',
    'bar',
    'capsule',
  ]) {
    assert.match(presets, new RegExp(`\\n  ${name}: \\{ \\.\\.\\.GLASS,`), name);
  }
  const shell = readFileSync(join(APP, 'src/ui/floating-primitives.tsx'), 'utf8');
  assert.doesNotMatch(shell, /bg-popover\/\d+|glassTintColor/);
});

test('a glass shell draws the shared glass pane, which macOS leaves to the system', () => {
  const shells = sources(APP).filter((path) =>
    /surfaceShellClass\("(?:capsule|pill)"\)|\bglassCapsuleStyle\}/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.ok(shells.length > 4);
  for (const path of shells) {
    const source = readFileSync(path, 'utf8');
    const count = (pattern) => source.match(pattern)?.length ?? 0;
    assert.equal(
      count(/<GlassFill\b/g),
      count(
        /<(?:View|Button|MenuButton)\b(?:(?!\n\s*<)[\s\S])*?(?:surfaceShellClass\("capsule"\)|\bglassCapsuleStyle\})/g,
      ),
      relative(APP, path),
    );
  }
  assert.match(readFileSync(join(APP, 'src/ui/floating-primitives.tsx'), 'utf8'), /<GlassFill /);
});

test('a popup window brings its own ground, since the system may draw nothing behind it', () => {
  const pane = readFileSync(join(APP, 'src/ui/glass-fill.tsx'), 'utf8');
  assert.match(pane, /when=\{popup\}[\s\S]*?bg-popover border /);
  for (const path of sources(APP)) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), /material: "blur"/, relative(APP, path));
  }
});

test('the glass pane is beside a surface that clips, never inside it, and falls back to frosted when no GPU', () => {
  const surface = readFileSync(join(APP, 'src/ui/floating-primitives.tsx'), 'utf8');
  assert.match(surface, /<If when=\{clips && [^}]+\}>\s*<GlassFill [^/]*\/>\s*<\/If>\s*<View\b/);
  assert.match(surface, /<If when=\{!clips && [^}]+\}>\s*<GlassFill/);
  const fill = readFileSync(join(APP, 'src/ui/glass-fill.tsx'), 'utf8');
  assert.match(fill, /Graphics\?\.hasCard/);
  assert.match(fill, /shadersAvailable\(\)/);
  assert.match(fill, /GLASS_PANE\.frosted/);
});

test('the frosted scrim routes through GLASS_PANE.scrim and degrades explicitly on glassRefused()', () => {
  const surface = readFileSync(join(APP, 'src/ui/floating-primitives.tsx'), 'utf8');
  assert.match(
    surface,
    /export function FrostedScrim\b[\s\S]*?when=\{glassRefused\(\)\}[\s\S]*?GLASS_PANE\.scrim/,
  );
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  assert.match(tokens, /scrim:\s*\{\s*backdropFilter:\s*"blur\(11px\)"/);
  const overlay = readFileSync(join(APP, 'src/features/conversation/FileDropOverlay.tsx'), 'utf8');
  assert.match(overlay, /<FrostedScrim\b/);
  assert.doesNotMatch(overlay, /\bbackdropFilter\b/);
});

test('every page scrolls under one shared top bar, whose fade lives in one file', () => {
  const pages = sources(APP).filter((path) => !path.endsWith('src/ui/top-bar.tsx'));
  const own = pages.filter((path) =>
    /<TitleBar class="h-\[52px\] w-full|_EDGE_FADE\b/.test(readFileSync(path, 'utf8')),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
  for (const page of [
    'conversation/TranscriptList',
    'shell/Sidebar',
    'settings/SettingsWindow',
    'shell/RightPanel',
  ]) {
    assert.match(readFileSync(join(APP, `src/features/${page}.tsx`), 'utf8'), /<TopBarScroll/);
  }
  for (const surface of [
    'conversation/ConversationPane',
    'tasks/TaskThreadTab',
    'conversation/SideChatTab',
  ]) {
    assert.match(readFileSync(join(APP, `src/features/${surface}.tsx`), 'utf8'), /<TranscriptList/);
  }
});

test('a choice from a list opens from PopUpButton', () => {
  const own = sources(APP).filter((path) =>
    /<Button\b(?:(?!<\/Button>)[\s\S])*?openNativeMenu\((?:(?!<\/Button>)[\s\S])*?\bchecked:/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
});

test('text fields share one skin', () => {
  const own = sources(APP).filter((path) =>
    /<Input\b(?:(?!\/>)[\s\S])*?class="[^"]*\bborder\b[^"]*\bbg-background\b/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
});

test('buttons have one skin', () => {
  const skins = sources(APP).filter((path) =>
    /function (?!CopyButton|MacButton|PopUpButton|SheetButton)\w*(?:SheetButton|PrimaryButton|PrimaryPill)\b|\b(?:bg|border)-button\b/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.deepEqual(
    skins.map((path) => relative(APP, path)),
    [],
  );
});

const HOVER_FILLS = new Set([
  'foreground/[0.055]',
  'foreground/[0.085]',
  'foreground/[0.12]',
  'foreground/80',
  'primary/90',
  'white/[0.2]',
  'resize/40',
]);

test('rows and plain buttons light up with one hover fill', () => {
  const other = sources(APP).flatMap((path) =>
    [
      ...readFileSync(path, 'utf8').matchAll(
        /(?<![\w-])hover:bg-([\w-]+(?:\/(?:\d+|\[[\d.]+\]))?)/g,
      ),
    ]
      .filter(([, fill]) => !HOVER_FILLS.has(fill))
      .map(([, fill]) => `${relative(APP, path)} ${fill}`),
  );
  assert.deepEqual(other, []);
});

test('dialogs, switches and spinners come from the shared native controls', () => {
  const own = sources(APP).flatMap((path) => {
    const file = relative(APP, path);
    const text = readFileSync(path, 'utf8');
    return [
      [/<Dialog\b/, 'src/ui/app-sheet.tsx'],
      [/import \{[^}]*\bSlider\b[^}]*\} from "nsh\/base"/, 'src/ui/value-slider.tsx'],
      [/<Switch\b/, 'src/ui/settings-parts.tsx'],
      [/animationName: "spin"/, 'src/ui/loading.tsx'],
      [/\bnativeComponent[<(]/, 'src/ui/native-controls.tsx'],
    ]
      .filter(([pattern, home]) => file !== home && pattern.test(text))
      .map(([pattern]) => `${file} ${pattern}`);
  });
  assert.deepEqual(own, []);
});

test('each hand-drawn effect is recognised', () => {
  assert.deepEqual(violations('class="rounded-2xl shadow-2xl"'), ['shadow']);
  assert.deepEqual(violations('style={{ glassEffect: "regular" }}'), ['glass']);
  assert.deepEqual(violations('<Window kind="popup" />'), ['popup window']);
  assert.deepEqual(violations('class="active:scale-[0.97]"'), ['press scale']);
  assert.deepEqual(violations('<Icon name="copy" size={13} />'), ['copy button']);
  assert.deepEqual(violations('class="bg-card"'), []);
});

test('glass keeps the shadow the system draws for it, and liquid overlays stay transparent without clear text glass', () => {
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  for (const fnName of ['glassOverPage', 'popoverGlassStyle', 'mediaOverlayGlassStyle']) {
    const start = tokens.indexOf(fnName);
    assert.ok(start > -1, fnName);
    const slice = tokens.slice(start, start + 500);
    assert.match(slice, /backgroundColor:\s*"transparent"/, fnName);
    assert.match(slice, /borderWidth:\s*0/, fnName);
    assert.doesNotMatch(slice, /#(?:ffffffef|252527eb|fffffff2|232326f2)/i, fnName);
  }
  const overPage = tokens.slice(
    tokens.indexOf('export const glassOverPage'),
    tokens.indexOf('export const popoverGlassStyle'),
  );
  assert.match(overPage, /glassEffect:\s*"regular interactive"/);
  assert.doesNotMatch(overPage, /"clear interactive"/);
  const presets = tokens.slice(
    tokens.indexOf('export const SURFACE_PRESETS'),
    tokens.indexOf('const FLAT_PRESETS'),
  );
  assert.doesNotMatch(presets, /"clear interactive"|glassTintColor|backgroundColor/);
  assert.match(tokens, /VIEWER_CONTROL[\s\S]{0,200}glassEffect:\s*"clear interactive"/);
  const shadowed = [...presets.matchAll(/\{[^{}]*(?:glassEffect|\.\.\.GLASS)[^{}]*\}/g)]
    .map((m) => m[0])
    .filter((glass) => glass.includes('boxShadow'));
  assert.deepEqual(
    shadowed.map((glass) => glass.match(/boxShadow: (\w+)/)?.[1]),
    ['FLOATING_SHADOW', 'COMPOSER_SHADOW'],
  );
});

test('vertical scrolling goes through AppScroll, which carries the system scroller', () => {
  const offenders = sources(APP)
    .map((path) => [relative(APP, path), readFileSync(path, 'utf8')])
    .filter(
      ([path, text]) =>
        path !== 'src/ui/app-scroll.tsx' &&
        [...text.matchAll(/<Scroll\b[^>]*/g)].some((m) => !/\bhorizontal\b/.test(m[0])),
    )
    .map(([path]) => path);
  assert.deepEqual(offenders, []);
});

test("the shipped client names nobody's home folder", () => {
  const shipped = [...sources(APP), join(APP, 'nsh.json')];
  const offenders = shipped
    .filter((path) => /\/Users\/(?!you\/)[a-z]/i.test(readFileSync(path, 'utf8')))
    .map((path) => relative(APP, path));
  assert.deepEqual(offenders, []);
});

test('layout animations go through the helper that respects reduced motion', () => {
  const helper = 'src/lib/animate-layout.ts';
  assert.match(readFileSync(join(APP, helper), 'utf8'), /if \(!reduceMotion\(\)\)/);
  const direct = sources(APP)
    .map((path) => relative(APP, path))
    .filter(
      (path) =>
        path !== helper && /\bLayoutAnimation\./.test(readFileSync(join(APP, path), 'utf8')),
    );
  assert.deepEqual(direct, []);
});

test('every background job the store exports is started by the app', () => {
  const exported = [
    ...readFileSync(join(APP, 'src/store/app-store.ts'), 'utf8').matchAll(
      /^\s+(start[A-Z]\w*),$/gm,
    ),
  ].map(([, name]) => name);
  assert.ok(exported.includes('startAppUpdateChecks'));
  const screens = [
    join(APP, 'App.tsx'),
    ...sources(join(APP, 'src')).filter((path) => !path.includes('/store/')),
  ];
  const code = screens.map((path) => readFileSync(path, 'utf8')).join('\n');
  assert.deepEqual(
    exported.filter((name) => !new RegExp(`\\b${name}\\(`).test(code)),
    [],
  );
});

const GLASS_ELEMENTS = new Set([
  'FloatingSurface',
  'GlassCircleButton',
  'GlassPillGroup',
  'NavHistoryPill',
]);
const GLASS_GROUNDS = new Set(['FloatingSurface', 'NativePopover']);
const FLAT_PRESETS = new Set(['card', 'control', 'track']);
const GLASS_STYLE =
  /\bglass(?:Capsule|Card|Panel)Style\b|\bVIEWER_CONTROL\.style\b|\bSURFACE_PRESETS\.(?!card\b|control\b|track\b)\w+/;

function nestedGlass(source) {
  const found = [];
  const attribute = (element, name) =>
    element.openingElement.attributes.find(
      (a) => a.type === 'JSXAttribute' && a.name.name === name,
    );
  const isFlat = (element) => FLAT_PRESETS.has(attribute(element, 'preset')?.value?.value);
  const visit = (node, onGlass) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, onGlass);
      return;
    }
    if (!node || typeof node.type !== 'string') return;
    if (node.type !== 'JSXElement') {
      for (const value of Object.values(node))
        if (value && typeof value === 'object') visit(value, onGlass);
      return;
    }
    const name = node.openingElement.name.name;
    const style = attribute(node, 'style');
    const drawsGlass =
      (GLASS_ELEMENTS.has(name) && !isFlat(node)) ||
      (style && GLASS_STYLE.test(source.slice(style.start, style.end)));
    if (onGlass && drawsGlass) found.push(source.slice(0, node.start).split('\n').length);
    visit(node.openingElement.attributes, onGlass);
    const ground =
      name === 'FloatingWindow'
        ? false
        : onGlass || drawsGlass || (GLASS_GROUNDS.has(name) && !isFlat(node));
    visit(node.children, ground);
  };
  visit(parseSync('source.tsx', source).program, false);
  return found;
}

test('no glass is drawn on glass', () => {
  const found = sources(APP)
    .filter((path) => path.endsWith('.tsx'))
    .map((path) => [relative(APP, path), nestedGlass(readFileSync(path, 'utf8'))])
    .filter(([, lines]) => lines.length > 0);
  assert.deepEqual(found, []);
});

test('the glass-on-glass check sees a nested shell and leaves flat, triggering and separate-window ones alone', () => {
  assert.deepEqual(
    nestedGlass('<NativePopover>\n<View style={glassCapsuleStyle} /></NativePopover>'),
    [2],
  );
  assert.deepEqual(
    nestedGlass(
      '<FloatingSurface preset="composer">{a() && <View style={{ ...SURFACE_PRESETS.pill }} />}</FloatingSurface>',
    ),
    [1],
  );
  assert.deepEqual(
    nestedGlass(
      '<NativePopover trigger={() => <View style={glassCapsuleStyle} />}><Row /></NativePopover>',
    ),
    [],
  );
  assert.deepEqual(
    nestedGlass('<FloatingSurface preset="card"><GlassPillGroup /></FloatingSurface>'),
    [],
  );
  assert.deepEqual(
    nestedGlass(
      '<FloatingSurface preset="popover"><FloatingWindow><FloatingSurface preset="tooltip" /></FloatingWindow></FloatingSurface>',
    ),
    [],
  );
});

const RAW_HEX_ALLOWLIST = new Set([
  'src/ui/surface-tokens.ts',
  'src/ui/search-engine-marks.ts',
  'src/ui/badge-glyphs.ts',
  'src/ui/scroll-edge.ts',
]);

const RAW_HEX_PATTERN =
  /(?<!url\()(?<!\w)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?!\w)|(?<=["'[:,\s])#[0-9a-fA-F]{4}(?=["'\],;)])/g;

function rawHexLines(source) {
  const found = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const matches = lines[i].match(RAW_HEX_PATTERN);
    if (matches) found.push(`L${i + 1}: ${matches.join(', ')}`);
  }
  return found;
}

test('no raw hex colors in apps/nsh/src/features or apps/nsh/src/ui outside token/brand registries', () => {
  const roots = [join(APP, 'src/features'), join(APP, 'src/ui')];
  const found = roots
    .flatMap((dir) => sources(dir))
    .map((filePath) => [relative(APP, filePath), filePath])
    .filter(([rel]) => !rel.endsWith('.mobile.tsx') && !RAW_HEX_ALLOWLIST.has(rel))
    .map(([rel, filePath]) => [rel, rawHexLines(readFileSync(filePath, 'utf8'))])
    .filter(([, hits]) => hits.length > 0);
  assert.deepEqual(found, []);
});

test('raw hex detector flags hex colors and ignores non-color hashes', () => {
  assert.deepEqual(rawHexLines('class="bg-[#0a6cff]"'), ['L1: #0a6cff']);
  assert.deepEqual(rawHexLines('fill="#fff" backgroundColor: "#ffb34059"'), [
    'L1: #fff, #ffb34059',
  ]);
  assert.deepEqual(rawHexLines('Refs #6559 url(#face) id="#top"'), []);
});

test('apps/nsh/src/api/types.ts imports shared record contracts instead of hand-mirroring them', () => {
  const src = readFileSync(join(APP, 'src/api/types.ts'), 'utf8');
  const requiredSharedImports = [
    'packages/shared/src/tools/git-settings',
    'packages/shared/src/protocol/worktrees-wire',
    'packages/shared/src/models/conversation-usage',
    'packages/shared/src/models/daily-usage',
    'packages/shared/src/protocol/machine-capabilities',
    'packages/shared/src/protocol/project',
    'packages/shared/src/protocol/stream',
    'packages/shared/src/protocol/thread-pr',
    'packages/shared/src/models/token-usage',
  ];
  for (const mod of requiredSharedImports) {
    assert.ok(src.includes(mod), `expected apps/nsh/src/api/types.ts to import from ${mod}`);
  }
  const forbiddenHandMirrors = [
    /^export interface ProjectRepository\b/m,
    /^export interface ProjectBranchesResponse\b/m,
    /^export interface MachineWorktree\b/m,
    /^export interface CairnThreadPr\b/m,
    /^export interface CleanupGroup\b/m,
    /^export interface SpeechModelState\b/m,
    /^export interface DailyUsageModel\b/m,
    /^export interface ConversationUsageModel\b/m,
    /^export interface ConversationUsageEntry\b/m,
    /^export interface ConversationUsageResponse\b/m,
    /^export type OarStreamRecordKind\s*=\s*\n\s*\|/m,
  ];
  for (const re of forbiddenHandMirrors) {
    assert.equal(
      re.test(src),
      false,
      `expected hand-mirrored declaration ${re} to be replaced by @cairn/shared import`,
    );
  }
});

test('floating windows clip their root to a declared continuous corner radius', () => {
  const floatingSrc = readFileSync(join(APP, 'src/ui/floating-primitives.tsx'), 'utf8');
  assert.match(
    floatingSrc,
    /export function FloatingWindow\(props:\s*\{[\s\S]*?\bcorner:\s*number;/,
    'FloatingWindow must declare a required corner: number prop',
  );
  assert.match(
    floatingSrc,
    /overflow:\s*"hidden"[\s\S]*?borderRadius:\s*props\.corner\s*\*\s*z\(\)[\s\S]*?borderCurve:\s*"continuous"/,
    'FloatingWindow root container must clip with continuous scaled corner radius',
  );
  const missingCorner = sources(join(APP, 'src')).flatMap((filePath) => {
    const text = readFileSync(filePath, 'utf8');
    const tags = [...text.matchAll(/<FloatingWindow\b[\s\S]*?>/g)].map((m) => m[0]);
    return tags.filter((tag) => !/\bcorner=/.test(tag)).map(() => relative(APP, filePath));
  });
  assert.deepEqual(missingCorner, []);
});

test('preset="composer" is owned exclusively by SharedComposerShell', () => {
  const owners = sources(join(APP, 'src'))
    .filter((filePath) => /\bpreset=["']composer["']/.test(readFileSync(filePath, 'utf8')))
    .map((filePath) => relative(APP, filePath));
  assert.deepEqual(owners, ['src/features/conversation/SharedComposerShell.tsx']);
});

function isMonochromeHex(hex) {
  if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) return false;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return Math.max(r, g, b) - Math.min(r, g, b) <= 8;
}

test('tokens.json defines monochrome selection color for light and dark and no raw selection overrides exist', () => {
  const tokens = JSON.parse(readFileSync(join(APP, 'tokens.json'), 'utf8'));
  const light = tokens?.cssVars?.light?.selection;
  const dark = tokens?.cssVars?.dark?.selection;
  assert.equal(isMonochromeHex('#ff000044'), false);
  assert.equal(isMonochromeHex('#3b82f6'), false);
  assert.ok(isMonochromeHex(light), `expected monochrome light selection token, got ${light}`);
  assert.ok(isMonochromeHex(dark), `expected monochrome dark selection token, got ${dark}`);
  const violations = sources(join(APP, 'src'))
    .map((filePath) => [relative(APP, filePath), readFileSync(filePath, 'utf8')])
    .filter(([rel]) => rel !== 'src/ui/surface-tokens.ts')
    .flatMap(([rel, text]) => {
      const hits = [];
      if (/selection:bg-(?!selection\b)/.test(text)) hits.push(`${rel}: raw selection:bg-*`);
      if (/selectionColor\s*:\s*["']#/.test(text)) hits.push(`${rel}: hardcoded selectionColor`);
      return hits;
    });
  assert.deepEqual(violations, []);
});

const GLASS_SHELL_CALL =
  /\bsurfaceShellClass\(\s*["'](?:capsule|pill|popover|palette|notice|tooltip|menu|bar|composer|question|sheet)["']\s*\)/;
const OVERFLOW_HIDDEN_CLASS = /\boverflow-hidden\b/;
const OVERFLOW_HIDDEN_STYLE = /\boverflow\s*:\s*["']hidden["']/;

function glassWithOverflowHidden(source) {
  const found = [];
  const attribute = (element, name) =>
    element.openingElement.attributes.find(
      (a) => a.type === 'JSXAttribute' && a.name.name === name,
    );
  const isFlat = (element) => FLAT_PRESETS.has(attribute(element, 'preset')?.value?.value);
  const attrText = (attr) => (attr ? source.slice(attr.start, attr.end) : '');
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'JSXElement') {
      const name = node.openingElement.name.name;
      const styleText = attrText(attribute(node, 'style'));
      const classText = attrText(attribute(node, 'class'));
      const drawsGlass =
        (GLASS_ELEMENTS.has(name) && !isFlat(node)) ||
        GLASS_STYLE.test(styleText) ||
        GLASS_SHELL_CALL.test(classText);
      const clipsOverflow =
        OVERFLOW_HIDDEN_CLASS.test(classText) || OVERFLOW_HIDDEN_STYLE.test(styleText);
      if (drawsGlass && clipsOverflow) {
        found.push(source.slice(0, node.start).split('\n').length);
      }
      visit(node.openingElement.attributes);
      visit(node.children);
      return;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(parseSync('source.tsx', source).program);
  return found;
}

test('no glass surface clips with overflow-hidden', () => {
  const found = sources(join(APP, 'src'))
    .filter((path) => path.endsWith('.tsx'))
    .map((path) => [relative(APP, path), glassWithOverflowHidden(readFileSync(path, 'utf8'))])
    .filter(([, lines]) => lines.length > 0);
  assert.deepEqual(found, []);
});

test('glass overflow-hidden detector catches clipping on glass and allows flat cards', () => {
  assert.deepEqual(
    glassWithOverflowHidden(
      '<View style={{ ...SURFACE_PRESETS.capsule }} class="h-9 overflow-hidden" />',
    ),
    [1],
  );
  assert.deepEqual(glassWithOverflowHidden('<GlassCircleButton class="overflow-hidden" />'), [1]);
  assert.deepEqual(
    glassWithOverflowHidden(
      '<View style={{ ...glassCapsuleStyle, overflow: "hidden" }} class="h-9" />',
    ),
    [1],
  );
  assert.deepEqual(
    glassWithOverflowHidden(
      '<View class={`h-9 $' + '{surfaceShellClass("pill")} overflow-hidden`} />',
    ),
    [1],
  );
  assert.deepEqual(
    glassWithOverflowHidden('<View class="rounded-[16px] bg-card overflow-hidden" />'),
    [],
  );
});

test('nsh.json declares an existing icon file for every packaged workflow target (#7719)', () => {
  const root = join(APP, '../..');
  const workflowsDir = join(root, '.github/workflows');
  const targets = new Set();
  for (const name of readdirSync(workflowsDir)) {
    if (!name.startsWith('nsh-') || !name.endsWith('.yml')) continue;
    const content = readFileSync(join(workflowsDir, name), 'utf8');
    for (const match of content.matchAll(
      /nsh\s+package\s+apps\/nsh\b[^\n]*--target\s+([a-z0-9-]+)/g,
    )) {
      const raw = match[1];
      targets.add(raw.startsWith('ios') ? 'ios' : raw);
    }
  }
  assert.ok(targets.size > 0, 'expected at least one packaged nsh target in workflows');
  const config = JSON.parse(readFileSync(join(APP, 'nsh.json'), 'utf8'));
  const iconField = config.icon;
  for (const target of [...targets].sort()) {
    const relPath = typeof iconField === 'string' ? iconField : iconField?.[target];
    assert.equal(typeof relPath, 'string', `apps/nsh/nsh.json is missing icon.${target}`);
    assert.ok(relPath.length > 0, `apps/nsh/nsh.json icon.${target} must not be empty`);
    assert.equal(
      existsSync(join(APP, relPath)),
      true,
      `apps/nsh/nsh.json icon.${target} (${relPath}) does not exist on disk`,
    );
  }
});

test('every nsh workflow packaging Linux AppImage installs appimagetool (#7719)', () => {
  const root = join(APP, '../..');
  const workflowsDir = join(root, '.github/workflows');
  const appimageWorkflows = [];
  for (const name of readdirSync(workflowsDir)) {
    if (!name.startsWith('nsh-') || !name.endsWith('.yml')) continue;
    const content = readFileSync(join(workflowsDir, name), 'utf8');
    if (/nsh\s+package\s+apps\/nsh\b[^\n]*--format\s+appimage\b/.test(content)) {
      appimageWorkflows.push({ name, content });
    }
  }
  assert.ok(appimageWorkflows.length > 0, 'expected at least one nsh workflow packaging AppImage');
  for (const { name, content } of appimageWorkflows) {
    assert.match(
      content,
      /scripts\/release\/install-appimagetool\.mjs/,
      `${name} packages Linux AppImage without running scripts/release/install-appimagetool.mjs`,
    );
    assert.match(
      content,
      /command -v appimagetool/,
      `${name} packages Linux AppImage without verifying appimagetool is on PATH`,
    );
  }
});

test('nsh workflows checking out an older decide SHA fetch install-appimagetool.mjs from github.sha (#7919)', () => {
  const root = join(APP, '../..');
  const workflowsDir = join(root, '.github/workflows');
  const checked = [];
  for (const name of readdirSync(workflowsDir)) {
    if (!name.startsWith('nsh-') || !name.endsWith('.yml')) continue;
    const content = readFileSync(join(workflowsDir, name), 'utf8');
    if (
      !/needs\.decide\.outputs\.sha/.test(content) ||
      !/scripts\/release\/install-appimagetool\.mjs/.test(content)
    ) {
      continue;
    }
    checked.push(name);
    assert.match(
      content,
      /ref:\s*\$\{\{\s*github\.sha\s*\}\}[\s\S]*?path:\s*\.ci-release-tools[\s\S]*?sparse-checkout:[\s\S]*?scripts\/release\/install-appimagetool\.mjs/,
      `${name} must sparse-checkout scripts/release/install-appimagetool.mjs at github.sha into .ci-release-tools so an older decide SHA cannot fail with MODULE_NOT_FOUND`,
    );
    assert.equal(
      /node\s+scripts\/release\/install-appimagetool\.mjs/.test(content),
      false,
      `${name} must not run scripts/release/install-appimagetool.mjs directly from the older decide SHA checkout`,
    );
    assert.match(
      content,
      /node\s+\.ci-release-tools\/scripts\/release\/install-appimagetool\.mjs/,
      `${name} must execute .ci-release-tools/scripts/release/install-appimagetool.mjs`,
    );
  }
  assert.ok(
    checked.length > 0,
    'expected at least one nsh workflow using decide SHA + appimagetool',
  );
});

test('task row surfaces keep default arrow cursor instead of pointing hand', () => {
  const taskFiles = [
    'src/features/tasks/TaskGroup.tsx',
    'src/ui/primitives.tsx',
    'src/ui/mention-chip.tsx',
    'src/features/conversation/QuotaRecapDivider.tsx',
  ];
  for (const rel of taskFiles) {
    const text = readFileSync(join(APP, rel), 'utf8');
    assert.match(text, /cursor:\s*"default"/, `${rel} must explicitly use cursor: "default"`);
    assert.equal(
      /cursor:\s*"pointer"/.test(text),
      false,
      `${rel} must not set cursor: "pointer" on task rows`,
    );
  }
});

test('media surfaces use shared INTERACTION_CURSOR.media token', () => {
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  assert.match(tokens, /export const INTERACTION_CURSOR\s*=\s*\{/);
  assert.match(tokens, /media:\s*"pointer"/);
  const attachments = readFileSync(
    join(APP, 'src/features/conversation/MessageAttachments.tsx'),
    'utf8',
  );
  assert.match(attachments, /INTERACTION_CURSOR\.media/);
  assert.match(attachments, /<LoadedImage\b[^>]*cursor=\{INTERACTION_CURSOR\.media\}/);
});

test('RightTabPill activates synchronously on press down without FILL.idle fade lag', () => {
  const text = readFileSync(join(APP, 'src/features/shell/RightPanel.tsx'), 'utf8');
  const start = text.indexOf('function RightTabPill(');
  assert.ok(start >= 0, 'RightTabPill definition must exist in RightPanel.tsx');
  const end = text.indexOf('\nexport function RightToolbar(', start);
  const block = text.slice(start, end > start ? end : text.length);
  assert.match(block, /onPressDown=\{\(\) => activateRightTab\(props\.tab\.id\)\}/);
  assert.equal(
    /\bFILL\.idle\b/.test(block),
    false,
    'RightTabPill must not use FILL.idle (150ms fade lag); use instant hover:bg-foreground/[0.055]',
  );
});

test('the words a user reads call a part of a task a sub-task', () => {
  const dir = join(APP, 'src/i18n');
  const hits = readdirSync(dir, { recursive: true })
    .filter((name) => String(name).endsWith('.ts'))
    .flatMap((name) =>
      readFileSync(join(dir, String(name)), 'utf8')
        .split('\n')
        .filter((line) => /助手|: "[^"]*(?<!desktop )\bhelpers?\b/i.test(line))
        .map((line) => `${name}: ${line.trim()}`),
    );
  assert.deepEqual(hits, []);
});

test('SegmentButton uses instant hover styling without FILL.idle fade lag', () => {
  const text = readFileSync(join(APP, 'src/ui/option-row.tsx'), 'utf8');
  const start = text.indexOf('export function SegmentButton(');
  assert.ok(start >= 0, 'SegmentButton definition must exist in option-row.tsx');
  const end = text.indexOf('\nconst SEGMENT_SLIDE', start);
  const block = text.slice(start, end > start ? end : text.length);
  assert.equal(
    /\bFILL\.idle\b/.test(block),
    false,
    'SegmentButton must not use FILL.idle (150ms fade lag); use instant hover:bg-foreground/[0.055]',
  );
  assert.match(block, /hover:bg-foreground\/\[0\.055\]/);
});

test('the selected fill of SegmentedControl slides without a layout animation, which would carry every view resized in the same commit', () => {
  const text = readFileSync(join(APP, 'src/ui/option-row.tsx'), 'utf8');
  assert.equal(/animateLayout|configureLayoutAnimation/.test(text), false);
  assert.match(text, /transitionProperty: "clip-path"/);
});

test('RightTabTrack lives inside RightPanel instead of RightToolbar and rightPanelTargetGeometry is retired', () => {
  const text = readFileSync(join(APP, 'src/features/shell/RightPanel.tsx'), 'utf8');
  const toolbarStart = text.indexOf('export function RightToolbar(');
  const trackStart = text.indexOf('function RightTabTrack(');
  const panelStart = text.indexOf('export function RightPanel(');
  assert.ok(toolbarStart >= 0, 'RightToolbar missing');
  assert.ok(trackStart > toolbarStart, 'RightTabTrack must follow RightToolbar');
  assert.ok(panelStart > trackStart, 'RightPanel must follow RightTabTrack');

  const toolbarBlock = text.slice(toolbarStart, trackStart);
  const panelBlock = text.slice(panelStart);
  assert.equal(toolbarBlock.includes('right-tab-track'), false);
  assert.equal(toolbarBlock.includes('RightTabTrack'), false);
  assert.equal(panelBlock.includes('<RightTabTrack'), true);

  const layoutText = readFileSync(join(APP, 'src/lib/window-layout.ts'), 'utf8');
  assert.equal(layoutText.includes('rightPanelTargetGeometry'), false);
});

function findPanelStoreLayoutAnimationViolations(source) {
  const hits = [];
  if (/\banimateLayout\s*\(/.test(source)) hits.push('animateLayout call');
  if (/\bfrom\s+["'][^"']*animate-layout["']/.test(source)) hits.push('animate-layout import');
  if (/\bLayoutAnimation\b/.test(source)) hits.push('LayoutAnimation reference');
  return hits;
}

test('panel store forbids animateLayout / LayoutAnimation and App follows rightExpandSlide', () => {
  // Negative control
  assert.deepEqual(
    findPanelStoreLayoutAnimationViolations(
      'import { animateLayout } from "../../lib/animate-layout";\nexport function toggle() { animateLayout("fold"); }',
    ),
    ['animateLayout call', 'animate-layout import'],
  );
  assert.deepEqual(findPanelStoreLayoutAnimationViolations('LayoutAnimation.configureNext({});'), [
    'LayoutAnimation reference',
  ]);
  assert.deepEqual(
    findPanelStoreLayoutAnimationViolations(
      'export function toggle() { rightExpanded.update((x) => !x); }',
    ),
    [],
  );

  const panelsSrc = readFileSync(join(APP, 'src/store/app-store/panels.ts'), 'utf8');
  assert.deepEqual(
    findPanelStoreLayoutAnimationViolations(panelsSrc),
    [],
    'apps/nsh/src/store/app-store/panels.ts must animate panels only through src/ui/panel-slide.ts, never animateLayout()',
  );

  const slideSrc = readFileSync(join(APP, 'src/ui/panel-slide.ts'), 'utf8');
  assert.match(slideSrc, /export const sidebarSlide\b/);
  assert.match(slideSrc, /export const rightSlide\b/);
  assert.match(slideSrc, /export const rightExpandSlide\b/);

  const appSrc = readFileSync(join(APP, 'App.tsx'), 'utf8');
  assert.match(appSrc, /rightExpandSlide\.follow\(\)/);
});

test('AppSheet routes Escape through JS keymap and macOS SheetAnchor::leaving skips hidden sheets', () => {
  const sheet = readFileSync(join(APP, 'src/ui/app-sheet.tsx'), 'utf8');
  assert.equal(sheet.includes('closeOnEscape'), false);
  assert.equal(sheet.includes('keymap.bind'), true);
  assert.equal(sheet.includes('escape:'), true);

  const macos = readFileSync(join(APP, 'native/src/platform/macos_components.rs'), 'utf8');
  const leavingIdx = macos.indexOf('fn leaving(');
  assert.ok(leavingIdx >= 0, 'SheetAnchor::leaving missing');
  assert.equal(macos.slice(leavingIdx, leavingIdx + 500).includes('if !sheet.isVisible()'), true);
});

const NSH_SRC_DIR = join(APP, 'src');
const VOICE_SOUNDS_PATH = join(NSH_SRC_DIR, 'lib/voice-sounds.ts');

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.nsh', 'native']);
const AUDIO_EXT = '(?:wav|mp3|ogg|m4a|aiff|flac|caf|aac)';
const BARE_AUDIO_ASSET_RE = new RegExp(
  `(["'\`])(?:\\.?\\/?assets\\/[^"'\`\\s]+\\.${AUDIO_EXT})\\1`,
  'gi',
);
const SOUND_OR_AUDIO_BARE_CALL_RE =
  /\b(?:Sound\.load|new\s+AudioPlayer)\s*\(\s*(["'`])(?!file:\/\/|https?:\/\/)[^"'`]*assets\/[^"'`]+\1/g;
const URL_AUDIO_IMPORT_RE = new RegExp(
  `^import\\s+[A-Za-z_$][\\w$]*\\s+from\\s+["'](\\.\\.\\/[^"']+\\.${AUDIO_EXT})\\?url["'];?`,
  'gm',
);

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

export function findBareBundledAudioViolations(source, fileLabel) {
  const violations = [];
  const lines = source.split('\n');
  lines.forEach((line, idx) => {
    for (const match of line.matchAll(BARE_AUDIO_ASSET_RE)) {
      violations.push(
        `${fileLabel}:${idx + 1}: bare audio asset string ${match[0]} (use ES module ?url import)`,
      );
    }
    for (const match of line.matchAll(SOUND_OR_AUDIO_BARE_CALL_RE)) {
      violations.push(
        `${fileLabel}:${idx + 1}: bare asset path passed to audio loader: ${match[0]}`,
      );
    }
  });
  return violations;
}

test('detector catches bare audio asset strings and Sound.load / AudioPlayer bare asset calls', () => {
  const bad = [
    'const x = "assets/sounds/dictation-start.wav";',
    'void Sound.load("assets/sounds/talk-start.wav");',
    'new AudioPlayer("assets/sounds/beep.mp3");',
  ].join('\n');
  const found = findBareBundledAudioViolations(bad, 'fixture.ts');
  assert.ok(found.length >= 3, `expected >= 3 violations, got ${found.length}`);

  const good = [
    'import startUrl from "../../assets/sounds/dictation-start.wav?url";',
    'void Sound.load(startUrl);',
    'new AudioPlayer("file:///tmp/reply.wav");',
  ].join('\n');
  assert.deepEqual(findBareBundledAudioViolations(good, 'fixture.ts'), []);
});

test('apps/nsh/src bans bare assets/* audio strings and bare Sound.load / AudioPlayer asset paths', () => {
  const violations = [];
  for (const file of walkTsFiles(NSH_SRC_DIR)) {
    const rel = relative(join(APP, '../..'), file);
    violations.push(...findBareBundledAudioViolations(readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(
    violations,
    [],
    `Found bare audio asset paths in apps/nsh/src:\n${violations.join('\n')}`,
  );
});

test('apps/nsh/src/lib/voice-sounds.ts bundles .wav assets via ?url imports and plays by default without a toggle', () => {
  assert.equal(
    existsSync(VOICE_SOUNDS_PATH),
    true,
    'expected apps/nsh/src/lib/voice-sounds.ts to exist',
  );
  const src = readFileSync(VOICE_SOUNDS_PATH, 'utf8');
  const imports = [...src.matchAll(URL_AUDIO_IMPORT_RE)].map((m) => m[1]);
  assert.ok(
    imports.length >= 4,
    `expected at least 4 ?url .wav imports in voice-sounds.ts, found ${imports.length}`,
  );
  for (const relImport of imports) {
    const resolved = resolve(dirname(VOICE_SOUNDS_PATH), relImport);
    assert.equal(existsSync(resolved), true, `imported sound asset does not exist: ${relImport}`);
  }
  assert.equal(
    src.includes('voicePrefs'),
    false,
    'voice-sounds.ts must play voice cues by default without gating on voicePrefs toggle',
  );
});

const STANDARD_EDITING_SHORTCUTS = ['mod+v', 'mod+c', 'mod+x', 'mod+a', 'mod+z', 'mod+shift+z'];

function extractBalancedCall(source, openParenIdx) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openParenIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openParenIdx, i + 1);
    }
  }
  return source.slice(openParenIdx);
}

export function findEditingKeymapHijackViolations(source, fileLabel) {
  const violations = [];
  const bindRe = /\bkeymap\.bind\s*\(/g;
  for (const match of source.matchAll(bindRe)) {
    const startIdx = match.index ?? 0;
    const openParen = source.indexOf('(', startIdx);
    if (openParen < 0) continue;
    const callText = extractBalancedCall(source, openParen);
    if (!/\bwhen\s*:\s*["']always["']/.test(callText)) continue;
    if (/\bpassThrough\s*:\s*true\b/.test(callText)) continue;
    for (const shortcut of STANDARD_EDITING_SHORTCUTS) {
      const escaped = shortcut.replaceAll('+', '\\+');
      const keyRe = new RegExp(`["']${escaped}["']`, 'i');
      if (keyRe.test(callText)) {
        const line = source.slice(0, startIdx).split('\n').length;
        violations.push(
          `${fileLabel}:${line}: keymap.bind binds standard editing shortcut "${shortcut}" with when:"always" without passThrough:true`,
        );
      }
    }
  }
  return violations;
}

test('detector blocks all standard editing shortcuts bound with when:"always" unless passThrough:true', () => {
  for (const shortcut of STANDARD_EDITING_SHORTCUTS) {
    const direct = `keymap.bind("${shortcut}", handler, { when: "always" });`;
    assert.equal(findEditingKeymapHijackViolations(direct, 'fixture.tsx').length, 1, shortcut);

    const mapForm = `keymap.bind({ "${shortcut}": handler }, { when: "always", overFocused: true });`;
    assert.equal(findEditingKeymapHijackViolations(mapForm, 'fixture.tsx').length, 1, shortcut);

    const passThrough = `keymap.bind("${shortcut}", handler, { when: "always", passThrough: true });`;
    assert.deepEqual(findEditingKeymapHijackViolations(passThrough, 'fixture.tsx'), [], shortcut);

    const scoped = `keymap.bind("${shortcut}", handler);`;
    assert.deepEqual(findEditingKeymapHijackViolations(scoped, 'fixture.tsx'), [], shortcut);
  }
});

test('apps/nsh/src does not hijack standard editing keymaps with when:"always" without passThrough:true', () => {
  const violations = [];
  for (const file of walkTsFiles(NSH_SRC_DIR)) {
    const rel = relative(join(APP, '../..'), file);
    violations.push(...findEditingKeymapHijackViolations(readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(
    violations,
    [],
    `Found standard editing keymap hijacks in apps/nsh/src:\n${violations.join('\n')}`,
  );
});

test('macOS/iOS glassEffect tokens keep interactive while nsh clips static glass (Refs #8016)', () => {
  const files = sources(join(APP, 'src'));
  const still = files.flatMap((path) =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => /glassEffect\s*:\s*["'](?:regular|clear)["']/.test(line))
      .map((line) => `${relative(APP, path)}: ${line.trim().split(':')[0]}`),
  );
  // The question card is still on purpose: it arrives in motion, where interactive glass keeps its system edge only by chance, so it draws its own (#9184).
  assert.deepEqual(still, ['src/ui/surface-tokens.ts: question']);
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  assert.match(tokens, /glassEffect\s*:\s*["']regular interactive["']/);
  assert.match(tokens, /VIEWER_CONTROL[\s\S]{0,200}glassEffect\s*:\s*["']clear interactive["']/);
});
test('OutputPreview keeps one AnnotatedPage, adapts fluidly without fixed mobile toggle, and forbids source view (#8267)', () => {
  const preview = readFileSync(join(APP, 'src/features/preview/OutputPreview.tsx'), 'utf8');
  const rightPanel = readFileSync(join(APP, 'src/features/shell/RightPanel.tsx'), 'utf8');
  const annotatedPage = readFileSync(join(APP, 'src/features/preview/AnnotatedPage.tsx'), 'utf8');
  assert.equal((preview.match(/<AnnotatedPage\b/g) ?? []).length, 1);
  assert.match(preview, /onPage=\{\(ref\) => registerPreviewPage\(props\.tab\.id, ref\)\}/);
  assert.match(preview, /testID="preview-version-picker"/);
  assert.match(preview, /testID="preview-compare-toggle"/);
  assert.match(preview, /testID="preview-restore-version"/);
  assert.match(preview, /testID="output-preview-stage"/);
  assert.doesNotMatch(preview, /output-preview-mobile-frame/);
  assert.doesNotMatch(preview, /preview-viewport-mobile/);
  assert.match(preview, /resolvePreviewBarDensity/);
  assert.match(preview, /animateLayout\("fold"/);
  assert.doesNotMatch(preview, /源码|sourceCode|viewSource/i);
  assert.match(annotatedPage, /if \(source === lastSource\) return;/);

  assert.doesNotMatch(rightPanel, /testID="right-viewport-btn"/);
  assert.match(rightPanel, /testID="right-output-menu"/);
  const rightPanelTabs = readFileSync(join(APP, 'src/features/shell/right-panel-tabs.ts'), 'utf8');
  assert.match(rightPanel, /rightToolbarWidth\(Boolean\(activeHtmlPreviewTab\(\)\)\)/);
  assert.match(rightPanelTabs, /hasHtmlPreview \? TOOLBAR_ACTION_PX : 0/);
  assert.match(rightPanel, /const CHROME_SLIDE\b/);
});

test('ANNOTATE_LAYER renders teardrop pins, pin-hover reverse target highlight, and frosted tooltip cards (#8267)', async () => {
  const { ANNOTATE_LAYER } = await import('../../apps/nsh/src/lib/annotate-page.ts');
  const windowListeners = new Map();
  let stageNode = null;
  const makeNode = (tag = 'div') => {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      offsetWidth: 0,
      offsetHeight: 0,
      style: {},
      children: [],
      attrs: {},
      appendChild(child) {
        this.children.push(child);
        if (this.tagName === 'SHADOW' && child.tagName === 'DIV') stageNode = child;
      },
      setAttribute(name, val) {
        this.attrs[name] = val;
      },
      getAttribute(name) {
        return this.attrs[name] ?? null;
      },
      attachShadow() {
        return makeNode('shadow');
      },
    };
    return node;
  };
  const collect = (node, out = []) => {
    if (!node) return out;
    out.push(node);
    for (const child of node.children ?? []) collect(child, out);
    return out;
  };
  const host = makeNode('cairn-annotate');
  const doc = {
    documentElement: makeNode('html'),
    querySelector: () => null,
    createElement: (tag) => (tag === 'cairn-annotate' ? host : makeNode(tag)),
    addEventListener() {},
  };
  const win = {
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 0,
    nsh: { postMessage() {} },
    postMessage() {},
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
  };
  const emitWindow = (type, ev) => {
    for (const fn of windowListeners.get(type) ?? []) fn(ev);
  };

  new Function(
    'window',
    'document',
    'innerWidth',
    'innerHeight',
    'requestAnimationFrame',
    ANNOTATE_LAYER,
  )(win, doc, 800, 600, (cb) => cb());

  const anchor = {
    kind: 'element',
    selector: 'button.cta',
    elementId: '',
    label: 'button',
    name: 'Submit',
    text: 'Submit',
    state: [],
  };
  emitWindow('message', {
    data: {
      type: 'cairn:annotate',
      state: {
        on: true,
        next: 2,
        picking: null,
        editing: null,
        reveal: null,
        pins: [{ id: 'n1', n: 1, status: 'draft', body: 'Make rounder', anchor }],
        words: {
          roles: { button: 'Button' },
          block: 'Block',
          sent: 'Sent',
          handled: 'Done',
          draft: 'Draft',
          editHint: 'Click to edit',
        },
      },
    },
  });
  emitWindow('message', {
    data: {
      type: 'od:comment-located',
      requestId: 'cairn:annotate',
      pageState: [],
      results: [{ id: 'n1', position: { x: 100, y: 120, width: 120, height: 40 } }],
    },
  });

  const pinNode = collect(stageNode).find((el) => el.getAttribute('data-pin') === 'n1');
  assert.ok(pinNode, 'draft pin should be rendered');
  assert.match(pinNode.className, /\bpin\b.*\bdraft\b/);

  emitWindow('mousemove', {
    target: host,
    composedPath: () => [pinNode, host],
    stopImmediatePropagation() {},
  });

  const rendered = collect(stageNode);
  assert.ok(
    rendered.some((el) => /\bbox\b.*\bpinned\b/.test(el.className)),
    'hovering a pin should highlight its anchored element',
  );
  assert.ok(rendered.some((el) => el.className === 'tip-head'));
  assert.ok(
    rendered.some((el) => el.className === 'tip-body' && el.textContent === 'Make rounder'),
  );
  assert.ok(
    rendered.some((el) => el.className === 'tip-foot' && el.textContent === 'Click to edit'),
  );
});

const RUNTIME_TRACE_ICON_FORBIDDEN_SYMBOLS = [
  'ActivityGroupGlyph',
  'trace-group-glyph',
  'work-tool-mark',
];

function runtimeTraceDecorativeIconViolations(source, { allowStepFailureClose = false } = {}) {
  const hits = [];
  for (const symbol of RUNTIME_TRACE_ICON_FORBIDDEN_SYMBOLS) {
    if (source.includes(symbol)) {
      hits.push(`forbidden runtime trace symbol "${symbol}"`);
    }
  }
  const { program } = parseSync('trace.tsx', source);
  const attrStringValue = (element, name) => {
    const attr = element.openingElement.attributes.find(
      (a) => a.type === 'JSXAttribute' && a.name?.name === name,
    );
    return attr?.value?.type === 'Literal' ? attr.value.value : null;
  };
  const visit = (node, enclosingFn) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, enclosingFn);
      return;
    }
    if (!node || typeof node.type !== 'string') return;
    const nextFn =
      node.type === 'FunctionDeclaration' && node.id?.name ? node.id.name : enclosingFn;
    if (node.type === 'JSXElement' && node.openingElement?.name?.name === 'Icon') {
      const iconName = attrStringValue(node, 'name');
      const allowedFailure =
        allowStepFailureClose && nextFn === 'StepFailure' && iconName === 'close';
      if (!allowedFailure) {
        const line = source.slice(0, node.start).split('\n').length;
        hits.push(
          `L${line}: decorative <Icon name=${iconName ?? '<expr>'}> inside ${nextFn ?? '<top-level>'}`,
        );
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') visit(value, nextFn);
    }
  };
  visit(program.body, null);
  return hits;
}

test('runtime trace minimal-icon detector catches decorative trace icons and allows StepFailure close icon', () => {
  assert.deepEqual(
    runtimeTraceDecorativeIconViolations(
      'function StepFailure() { return <Icon name="close" size={12} />; }',
      { allowStepFailureClose: true },
    ),
    [],
  );
  assert.ok(
    runtimeTraceDecorativeIconViolations(
      'function ToolStepRow() { return <View testID="work-tool-mark"><Icon name="terminal" size={16} /></View>; }',
      { allowStepFailureClose: true },
    ).length >= 2,
  );
  assert.ok(
    runtimeTraceDecorativeIconViolations(
      'function ActivityGroupGlyph() { return <View testID="trace-group-glyph"><Icon name="sparkles" size={15} /></View>; }',
      { allowStepFailureClose: true },
    ).length >= 3,
  );
});

test('runtime execution traces render zero decorative icons (apps/nsh/AGENTS.md)', () => {
  const workTrace = readFileSync(join(APP, 'src/features/conversation/WorkTrace.tsx'), 'utf8');
  assert.deepEqual(
    runtimeTraceDecorativeIconViolations(workTrace, { allowStepFailureClose: true }),
    [],
  );
  for (const rel of [
    'src/features/conversation/RememberedStepRow.tsx',
    'src/features/conversation/TurnSummaryCards.tsx',
  ]) {
    const src = readFileSync(join(APP, rel), 'utf8');
    assert.deepEqual(
      runtimeTraceDecorativeIconViolations(src, { allowStepFailureClose: false }),
      [],
      `${rel} must not render decorative <Icon> elements during runtime execution`,
    );
  }
  const summarySrc = readFileSync(
    join(APP, 'src/features/conversation/TurnSummaryCards.tsx'),
    'utf8',
  );
  assert.equal(
    summarySrc.includes('TurnOutputsCard'),
    false,
    'dead TurnOutputsCard must stay retired',
  );
  assert.equal(summarySrc.includes('CategoryBar'), false, 'colored CategoryBar must stay retired');
});

test('every thumb surface pairs with bg-toolbar-tab so macOS native glass stays crisp white instead of transparent', () => {
  const thumbUsers = sources(APP).filter((path) =>
    /surfaceShellClass\("thumb"\)/.test(readFileSync(path, 'utf8')),
  );
  assert.ok(
    thumbUsers.length >= 2,
    'expected both RightPanel and ComputerLive to use thumb surface',
  );
  for (const path of thumbUsers) {
    const src = readFileSync(path, 'utf8');
    if (relative(APP, path) === 'src/ui/surface-tokens.ts') continue;
    assert.match(
      src,
      /surfaceShellClass\("thumb"\)\}[\s\S]{0,120}bg-toolbar-tab/,
      `${relative(APP, path)} uses surfaceShellClass("thumb") without bg-toolbar-tab`,
    );
  }
});
