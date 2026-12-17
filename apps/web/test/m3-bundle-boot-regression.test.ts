import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import {
  desktopPermissionStateSchema,
  memoryToolParamsSchemas,
  RECORD_SCHEMAS,
} from '@cairn/shared';
import { parseSync } from 'oxc-parser';
import { describe, expect, test } from 'vitest';
import { GENUI_CATALOG, resolveIcon } from '../src/genui/catalog.js';
import { SYNC_ICONS } from '../src/genui/icons.js';
import { parseGenuiInlineTag } from '../src/genui/inline.js';
import { pureSharedZodSchemas, transformSharedZodSource } from '../vite.config.js';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = resolve(WEB_ROOT, 'dist');
const ASSETS_DIR = resolve(DIST_DIR, 'assets');

function buildStaticImportMap(jsFiles: readonly string[]): Map<string, string[]> {
  const depsByFile = new Map<string, string[]>();
  for (const file of jsFiles) {
    const code = readFileSync(resolve(ASSETS_DIR, file), 'utf8');
    const { program } = parseSync(file, code, { sourceType: 'module' });
    const deps: string[] = [];
    for (const node of program.body) {
      if (
        (node.type === 'ImportDeclaration' ||
          node.type === 'ExportNamedDeclaration' ||
          node.type === 'ExportAllDeclaration') &&
        node.source?.value.startsWith('./')
      ) {
        deps.push(node.source.value.slice(2));
      }
    }
    depsByFile.set(file, deps);
  }
  return depsByFile;
}

function walkStaticGraph(entryFile: string, depsByFile: ReadonlyMap<string, string[]>): string[] {
  const visited = new Set<string>();
  const stack = [entryFile];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    for (const dep of depsByFile.get(current) ?? []) {
      stack.push(dep);
    }
  }
  return [...visited];
}

function findStaticCycles(
  jsFiles: readonly string[],
  depsByFile: ReadonlyMap<string, string[]>,
): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const visit = (node: string): void => {
    indices.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);

    for (const dep of depsByFile.get(node) ?? []) {
      if (!indices.has(dep)) {
        visit(dep);
        lowlink.set(node, Math.min(lowlink.get(node) ?? index, lowlink.get(dep) ?? index));
      } else if (onStack.has(dep)) {
        lowlink.set(node, Math.min(lowlink.get(node) ?? index, indices.get(dep) ?? index));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const member = stack.pop();
        if (member === undefined) break;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) cycles.push(component);
    }
  };

  for (const file of jsFiles) {
    if (!indices.has(file)) visit(file);
  }
  return cycles;
}

function countZodVendorCalls(file: string, code: string): number {
  const { program } = parseSync(file, code, { sourceType: 'module' });
  const zodLocals = new Set<string>();
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration' && node.source.value.includes('zod-vendor-')) {
      for (const spec of node.specifiers) {
        if (spec.local?.name) zodLocals.add(spec.local.name);
      }
    }
  }
  let total = 0;
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = node as Record<string, unknown>;
    if (record.type === 'CallExpression') {
      const callee = record.callee as Record<string, unknown> | undefined;
      const calleeName =
        callee?.type === 'Identifier'
          ? callee.name
          : callee?.type === 'MemberExpression'
            ? (callee.object as Record<string, unknown> | undefined)?.name
            : undefined;
      if (typeof calleeName === 'string' && zodLocals.has(calleeName)) {
        total += 1;
      }
    }
    for (const value of Object.values(record)) {
      if (value !== null && typeof value === 'object') walk(value);
    }
  };
  walk(program);
  return total;
}

describe('M3 F14: GenUI inline zero-dep scanner & static Lucide catalog', () => {
  test('genui/inline.ts has zero static imports of catalog, engine, or acorn', () => {
    const src = readFileSync(resolve(WEB_ROOT, 'src/genui/inline.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]\.\/catalog(?:\.js)?['"]/);
    expect(src).not.toMatch(/from\s+['"]\.\/engine(?:\/[^'"]+)?['"]/);
    expect(src).not.toMatch(/acorn/);
  });

  test('parseGenuiInlineTag handles single-token pairs, entities, bare booleans, quotes, and rejects invalid shapes', () => {
    expect(parseGenuiInlineTag('<Icon name="x-circle" color="danger" inline/>')).toEqual({
      tag: 'Icon',
      props: { name: 'x-circle', color: 'danger', inline: true },
    });
    expect(parseGenuiInlineTag('<Icon inline color="danger" name="check" />')).toEqual({
      tag: 'Icon',
      props: { inline: true, color: 'danger', name: 'check' },
    });
    expect(parseGenuiInlineTag('<Badge tone="success">ok</Badge>')).toEqual({
      tag: 'Badge',
      props: { tone: 'success' },
      text: 'ok',
    });
    expect(parseGenuiInlineTag('<Badge></Badge>')).toEqual({
      tag: 'Badge',
      props: {},
    });
    expect(parseGenuiInlineTag('<Badge>\n  \n</Badge>')).toEqual({
      tag: 'Badge',
      props: {},
    });
    expect(parseGenuiInlineTag('<Badge>hello\n  world</Badge>')).toEqual({
      tag: 'Badge',
      props: {},
      text: 'hello world',
    });
    expect(
      parseGenuiInlineTag('<Badge title="a &gt; b &amp; &#35;&#x26;">x &lt; y &quot;ok&quot;</Badge>'),
    ).toEqual({
      tag: 'Badge',
      props: { title: 'a > b & #&' },
      text: 'x < y "ok"',
    });
    expect(parseGenuiInlineTag('<Badge title="a > b">ok</Badge>')).toEqual({
      tag: 'Badge',
      props: { title: 'a > b' },
      text: 'ok',
    });
    expect(parseGenuiInlineTag('<Icon name="a /> b"/>')).toEqual({
      tag: 'Icon',
      props: { name: 'a /> b' },
    });
    expect(parseGenuiInlineTag('<Badge>&#x999999;</Badge>')).toEqual({
      tag: 'Badge',
      props: {},
      text: '&#x999999;',
    });
    expect(parseGenuiInlineTag('<Badge>\n  &#32;\n</Badge>')).toEqual({
      tag: 'Badge',
      props: {},
    });
    expect(parseGenuiInlineTag('<Badge>a&#10;  b</Badge>')).toEqual({
      tag: 'Badge',
      props: {},
      text: 'a b',
    });
    expect(parseGenuiInlineTag('<Badge tone="info">a &mdash; b</Badge>')).toEqual({
      tag: 'Badge',
      props: { tone: 'info' },
      text: 'a \u2014 b',
    });
    expect(parseGenuiInlineTag('<Badge tone="info">a &gt; b</Badge>')).toEqual({
      tag: 'Badge',
      props: { tone: 'info' },
      text: 'a > b',
    });
    expect(
      parseGenuiInlineTag(
        '<Badge title="a&nbsp;b">&ndash;&hellip;&rarr;&larr;&copy;&times;</Badge>',
      ),
    ).toEqual({
      tag: 'Badge',
      props: { title: 'a\u00a0b' },
      text: '\u2013\u2026\u2192\u2190\u00a9\u00d7',
    });

    expect(parseGenuiInlineTag('<Icon name={which}/>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Icon size={16}/>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Icon {...props}/>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Icon name=check/>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Icon name="check')).toBeUndefined();
    expect(parseGenuiInlineTag('<Badge>ok</Icon>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Badge><Icon name="check"/></Badge>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Badge>ok</Badge> extra')).toBeUndefined();
    expect(parseGenuiInlineTag('<Button label="go"/>')).toBeUndefined();
    expect(parseGenuiInlineTag('<Badge>{expr}</Badge>')).toBeUndefined();
  });

  test('genui/catalog.tsx omits dynamicIconImports and resolves all documented GenUI icons synchronously', () => {
    const src = readFileSync(resolve(WEB_ROOT, 'src/genui/catalog.tsx'), 'utf8');
    expect(src).not.toContain('dynamicIconImports');
    for (const name of [
      'database',
      'git-branch',
      'circle-check',
      'circle-x',
      'triangle-alert',
      'info',
      'terminal',
      'check',
    ]) {
      expect(resolveIcon(name), name).toBeDefined();
    }
    expect(resolveIcon('x-circle')).toBe(resolveIcon('circle-x'));
    expect(Object.hasOwn(SYNC_ICONS, 'down-arrow')).toBe(false);
    expect(resolveIcon('down-arrow')).toBe(resolveIcon('arrow-down'));
    expect(resolveIcon('not-an-icon')).toBeUndefined();
    expect(Object.getPrototypeOf(SYNC_ICONS)).toBeNull();
    expect(Object.isFrozen(SYNC_ICONS)).toBe(true);
    for (const key of [
      'constructor',
      'CONSTRUCTOR',
      '  constructor  ',
      '__proto__',
      '__PROTO__',
      'toString',
      'valueOf',
      'hasOwnProperty',
    ]) {
      expect(resolveIcon(key), key).toBeUndefined();
    }
    expect(GENUI_CATALOG.Icon?.({ name: 'constructor' })).toBeNull();
    expect(GENUI_CATALOG.Icon?.({ name: '__proto__' })).toBeNull();
  });
});

describe('M3 F15: browser provider preset decoupling & lazy AddProviderFlow', () => {
  test('create-provider-dialog uses PROVIDER_PRESET_META instead of PROVIDER_PRESET_DEFAULTS', () => {
    const src = readFileSync(resolve(WEB_ROOT, 'src/resources/create-provider-dialog.tsx'), 'utf8');
    expect(src).toContain('@cairn/shared/provider-preset-meta');
    expect(src).toContain('PROVIDER_PRESET_META');
    expect(src).toContain('Object.hasOwn(PROVIDER_PRESET_META');
    expect(src).not.toContain('PROVIDER_PRESET_DEFAULTS');
  });

  test('providers-page and first-run-setup lazy-load AddProviderFlow with warmup: false', () => {
    for (const rel of ['src/resources/providers-page.tsx', 'src/board/first-run-setup.tsx']) {
      const src = readFileSync(resolve(WEB_ROOT, rel), 'utf8');
      expect(src, rel).not.toMatch(/^import\s+\{[^}]*\bAddProviderFlow\b/m);
      expect(src, rel).toContain("import('./add-provider-flow.js')".replace('./', rel.includes('board/') ? '../resources/' : './'));
      expect(src, rel).toContain('warmup: false');
      expect(src, rel).toContain('<Suspense');
    }
  });
});

describe('M3 F16: parallel main.tsx boot, PostCSS cleanup, and Tailwind @source scoping', () => {
  test('main.tsx eliminates serial discarded dynamic import hops and loads en dict in parallel', () => {
    const src = readFileSync(resolve(WEB_ROOT, 'src/main.tsx'), 'utf8');
    expect(src).not.toContain("import('react')");
    expect(src).not.toContain("import('react-router')");
    expect(src).not.toContain("import('./api/provider.js')");
    expect(src).not.toContain("import('./components/ui/button.js')");
    expect(src).toMatch(
      /Promise\.all\(\[\s*import\(['"]\.\/App\.js['"]\),\s*import\(['"]\.\/desktop-shell\.js['"]\),\s*enDictReady\s*\]\)/,
    );
    expect(src).toContain("import('./chief/chief-root.js')");
    expect(src).toContain("import('./routes/board-page.js')");
    expect(src).toContain("import('./settings/settings-page.js')");
    expect(src).toContain("preloadRouteChunks('cairn-preload-board')");
    expect(src).toContain("preloadRouteChunks('cairn-preload-settings')");
    expect(src).toContain('hasPersistedQueryCache');
    expect(src).toContain("typeof raw === 'string' && raw.trim().length > 0");
    expect(src).toContain('window.setTimeout(scheduleDeferredBoot, 1_500)');
    expect(src).not.toContain('window.setTimeout(scheduleDeferredBoot, 50)');
  });

  test('postcss.config.js omits autoprefixer and app.css scopes Tailwind to src excluding en.ts', () => {
    const postcss = readFileSync(resolve(WEB_ROOT, 'postcss.config.js'), 'utf8');
    expect(postcss).not.toContain('autoprefixer');
    const css = readFileSync(resolve(WEB_ROOT, 'src/styles/app.css'), 'utf8');
    expect(css).toContain('@import "tailwindcss" source("..");');
    expect(css).toContain('@source not "../i18n/en.ts";');
  });
});

describe('M3 built dist/ bundle, chunking & modulepreload invariants', () => {
  test.runIf(existsSync(resolve(DIST_DIR, 'index.html')))(
    'meets all F14, F15, and F16 bundle budgets in apps/web/dist/',
    () => {
      const allAssets = readdirSync(ASSETS_DIR);
      const jsFiles = allAssets.filter((file) => file.endsWith('.js'));
      const cssFiles = allAssets.filter((file) => file.endsWith('.css'));

      expect(jsFiles.length).toBeLessThan(900);

      const standaloneLucide = jsFiles.filter((file) => {
        if (file.startsWith('lucide-vendor-')) return false;
        const content = readFileSync(resolve(ASSETS_DIR, file), 'utf8');
        return (
          content.includes('createLucideIcon') ||
          content.includes('__iconNode') ||
          content.includes('__iconData')
        );
      });
      expect(standaloneLucide).toEqual([]);

      const llmSdkChunks = jsFiles.filter((file) =>
        /^(?:openai|google-shared|anthropic-messages|google-vertex|mistral-conversations|azure-openai)-/.test(
          file,
        ),
      );
      expect(llmSdkChunks).toEqual([]);

      const depsByFile = buildStaticImportMap(jsFiles);
      expect(findStaticCycles(jsFiles, depsByFile)).toEqual([]);

      for (const singlePrefix of ['remote-update-toast-', 'account-dialogs-', 'route-prefetch-']) {
        const matched = jsFiles.filter(
          (file) => file.startsWith(singlePrefix) && !file.startsWith('route-prefetch-bus-'),
        );
        expect(matched.length, singlePrefix).toBeLessThanOrEqual(1);
      }

      for (const routePrefix of [
        'board-page-',
        'settings-page-',
        'model-routing-page-',
        'skills-page-',
        'project-new-page-',
      ]) {
        const entry = jsFiles.find((file) => file.startsWith(routePrefix));
        expect(entry, routePrefix).toBeDefined();
        if (entry === undefined) continue;
        const graph = walkStaticGraph(entry, depsByFile);
        expect(graph.length, routePrefix).toBeLessThan(25);
        if (routePrefix === 'board-page-' || routePrefix === 'skills-page-') {
          expect(graph.filter((file) => file.startsWith('catalog-'))).toEqual([]);
          expect(graph.filter((file) => file.startsWith('genui-parser-'))).toEqual([]);
        }
        if (routePrefix === 'model-routing-page-' || routePrefix === 'project-new-page-') {
          expect(graph.filter((file) => file.startsWith('add-provider-flow-'))).toEqual([]);
        }
        if (routePrefix === 'board-page-') {
          expect(graph.filter((file) => file.startsWith('settings-shared-'))).toEqual([]);
          expect(graph.filter((file) => file.startsWith('dialogs-shared-'))).toEqual([]);
          expect(graph.filter((file) => file.startsWith('qr-code-'))).toEqual([]);
        }
        if (routePrefix === 'settings-page-') {
          expect(graph.filter((file) => file.startsWith('brand-icons-'))).toEqual([]);
          expect(graph.filter((file) => file.startsWith('markdown-kit-'))).toEqual([]);
          expect(graph.filter((file) => file.startsWith('dialogs-shared-'))).toEqual([]);
          expect(graph.filter((file) => file.startsWith('qr-code-'))).toEqual([]);
        }
      }

      const appEntry = jsFiles.find((file) => file.startsWith('App-'));
      expect(appEntry).toBeDefined();
      if (appEntry !== undefined) {
        const appGraph = walkStaticGraph(appEntry, depsByFile);
        expect(appGraph.filter((file) => file.startsWith('brand-icons-'))).toEqual([]);
        expect(appGraph.filter((file) => file.startsWith('markdown-kit-'))).toEqual([]);
        expect(appGraph.filter((file) => file.startsWith('settings-shared-'))).toEqual([]);
        expect(appGraph.filter((file) => file.startsWith('dialogs-shared-'))).toEqual([]);
        expect(appGraph.filter((file) => file.startsWith('qr-code-'))).toEqual([]);
      }

      const zodVendorChunk = jsFiles.find((file) => file.startsWith('zod-vendor-'));
      expect(zodVendorChunk).toBeDefined();
      if (zodVendorChunk !== undefined) {
        const zodVendorCode = readFileSync(resolve(ASSETS_DIR, zodVendorChunk), 'utf8');
        expect(zodVendorCode).not.toContain('__cairnLazyZod');
        expect(zodVendorCode).not.toContain('cairn-lazy-zod');
      }

      const appCoreChunk = jsFiles.find((file) => file.startsWith('app-core-'));
      expect(appCoreChunk).toBeDefined();
      if (appCoreChunk !== undefined) {
        const appCoreCode = readFileSync(resolve(ASSETS_DIR, appCoreChunk), 'utf8');
        expect(statSync(resolve(ASSETS_DIR, appCoreChunk)).size).toBeLessThan(330_000);
        expect(gzipSync(appCoreCode).length).toBeLessThan(115_000);
        expect(countZodVendorCalls(appCoreChunk, appCoreCode)).toBeLessThan(700);
        expect(appCoreCode).not.toContain('__cairnLazyZod');
        expect(appCoreCode).not.toContain('cairn-lazy-zod');
        expect(appCoreCode).not.toContain('M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0');
        expect(appCoreCode).not.toContain('编写 CONTRIBUTING.md');
        expect(appCoreCode).not.toContain('r3-gateway');
        expect(appCoreCode).not.toContain('scheduleIdlePrefetch');
        expect(appCoreCode).not.toContain('You own this task end to end');
        expect(appCoreCode).not.toContain('not the Coordinator computer desktop');
        expect(appCoreCode).not.toContain('The Coordinator computer desktop, not the user');
      }

      const lazyProxyChunks = jsFiles.filter((file) => {
        const content = readFileSync(resolve(ASSETS_DIR, file), 'utf8');
        return content.includes('__cairnLazyZod') || content.includes('cairn-lazy-zod');
      });
      expect(lazyProxyChunks).toEqual([]);

      const appShellChunk = jsFiles.find((file) => file.startsWith('app-shell-'));
      expect(appShellChunk).toBeDefined();
      if (appShellChunk !== undefined) {
        const appShellCode = readFileSync(resolve(ASSETS_DIR, appShellChunk), 'utf8');
        expect(statSync(resolve(ASSETS_DIR, appShellChunk)).size).toBeLessThan(230_000);
        expect(appShellCode).not.toContain('AlmaLinux');
        expect(appShellCode).not.toContain('account-switch-keep');
        expect(appShellCode).not.toContain('native_message_id');
        expect(appShellCode).not.toContain('0,10,16,');
      }

      const semverChunks = jsFiles.filter((file) => {
        const content = readFileSync(resolve(ASSETS_DIR, file), 'utf8');
        return /\bSemVer\b|Invalid Version:/.test(content);
      });
      expect(semverChunks).toEqual([]);

      const addProviderChunk = jsFiles.find((file) => file.startsWith('add-provider-flow-'));
      expect(addProviderChunk).toBeDefined();
      if (addProviderChunk !== undefined) {
        expect(statSync(resolve(ASSETS_DIR, addProviderChunk)).size).toBeLessThan(100_000);
      }

      const indexChunk = jsFiles.find((file) => file.startsWith('index-'));
      expect(indexChunk).toBeDefined();
      if (indexChunk !== undefined) {
        const gzBytes = gzipSync(readFileSync(resolve(ASSETS_DIR, indexChunk))).length;
        expect(gzBytes).toBeLessThan(150 * 1024);
      }

      const html = readFileSync(resolve(DIST_DIR, 'index.html'), 'utf8');
      const preloadHrefs = [...html.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*href="([^"]+)"[^>]*>/g)].map(
        (match) => match[1] ?? '',
      );
      for (const required of [
        'rolldown-runtime-',
        'react-vendor-',
        'router-query-vendor-',
        'base-ui-vendor-',
        'ui-vendor-',
        'app-core-',
        'app-shell-',
        'desktop-shell-',
        'App-',
        'chief-root-',
      ]) {
        expect(preloadHrefs.some((href) => href.includes(required)), required).toBe(true);
      }
      for (const forbidden of [
        'xterm-vendor-',
        'pdf-vendor-',
        'docx-vendor-',
        'novnc-vendor-',
        'genui-parser-',
        'catalog-',
        'add-provider-flow-',
      ]) {
        expect(preloadHrefs.some((href) => href.includes(forbidden)), forbidden).toBe(false);
      }
      expect(preloadHrefs.some((href) => /\/en-[^/]+\.js$/.test(href))).toBe(false);

      for (const metaName of ['cairn-preload-board', 'cairn-preload-settings']) {
        const match = html.match(new RegExp(`<meta\\b[^>]*name="${metaName}"[^>]*content="([^"]+)"[^>]*>`));
        expect(match?.[1], metaName).toBeDefined();
        const routeHrefs = (match?.[1] ?? '').split(',').filter(Boolean);
        expect(routeHrefs.length, metaName).toBeGreaterThan(0);
        for (const href of routeHrefs) {
          const rel = href.startsWith('/') ? href.slice(1) : href;
          expect(existsSync(resolve(DIST_DIR, rel)), `${metaName}:${href}`).toBe(true);
          for (const forbidden of [
            'xterm-vendor-',
            'pdf-vendor-',
            'docx-vendor-',
            'novnc-vendor-',
            'genui-parser-',
            'catalog-',
            'add-provider-flow-',
          ]) {
            expect(href.includes(forbidden), `${metaName}:${forbidden}`).toBe(false);
          }
          expect(/\/en-[^/]+\.js$/.test(href), `${metaName}:en`).toBe(false);
        }
        if (metaName === 'cairn-preload-settings') {
          for (const boardOnly of ['board-page-', 'board-stream-', 'brand-icons-', 'markdown-kit-']) {
            expect(routeHrefs.some((href) => href.includes(boardOnly)), boardOnly).toBe(false);
          }
        }
      }

      const cssFile = cssFiles.find((file) => file.startsWith('index-'));
      expect(cssFile).toBeDefined();
      if (cssFile !== undefined) {
        const cssContent = readFileSync(resolve(ASSETS_DIR, cssFile), 'utf8');
        expect(cssContent).not.toContain('.text-red-500');
        expect(cssContent).not.toContain('.transition-all');
      }
    },
  );
});

describe('M3 pureSharedZodSchemas AST soundness & Zod v4 native parity', () => {
  const sharedFixtureId = '/repo/packages/shared/src/records/sample.ts';
  const parseFixture = (source: string) =>
    parseSync('sample.js', source, { sourceType: 'module' }).program;
  const pureIifePrefix = '/*' + '#__PURE__*/ (() => (';

  test('pureSharedZodSchemas emits unwrapped pure IIFEs with no virtual Proxy module hooks', () => {
    const plugin = pureSharedZodSchemas();
    expect(plugin.name).toBe('pure-shared-zod-schemas');
    expect(plugin.apply).toBe('build');
    expect('resolveId' in plugin).toBe(false);
    expect('load' in plugin).toBe(false);
    expect(
      transformSharedZodSource(
        "import { z } from 'zod'; export const s = z.string();",
        '/repo/apps/web/src/not-shared.ts',
        parseFixture,
      ),
    ).toBeNull();
  });

  test('does not wrap non-schema member chains, 0-arg meta(), optional chains, or impure calls', () => {
    const negativeLines = [
      "export const hasRed = colorSchema.options.includes('red');",
      'export const upperColors = colorSchema.options.map((c) => c.toUpperCase());',
      "export const firstStarts = colorSchema.options[0].startsWith('r');",
      'export const trimmed = colorSchema.options[0].trim();',
      'export const metaVal = colorSchema.meta();',
      'export const descTrim = colorSchema.description?.trim();',
      "export const mutated = someMap.set('k', colorSchema);",
      'export const mapped = items.map((x) => sideEffect(x));',
      'export const mappedSchemas = [colorSchema].map((x) => sideEffect(x));',
      'export const impureNested = z.object({ bad: sideEffect() }).strict();',
    ];
    const source = [
      "import { z } from 'zod';",
      "export const colorSchema = z.enum(['red', 'blue']);",
      ...negativeLines,
    ].join('\n');

    const result = transformSharedZodSource(source, sharedFixtureId, parseFixture);
    expect(result).not.toBeNull();
    const out = result?.code ?? '';
    expect(out).not.toContain('__cairnLazyZod');
    expect(out).not.toContain('cairn-lazy-zod');
    expect(out).toContain(`export const colorSchema = ${pureIifePrefix}z.enum(['red', 'blue'])))();`);
    for (const line of negativeLines) {
      expect(out, line).toContain(line);
    }
  });

  test('does not wrap delete operators, Object.freeze, unsafe .meta() args, or object accessors', () => {
    const negativeLines = [
      "export const deleteDescribe = z.string().describe(delete globalState.flag ? 'a' : 'b');",
      'export const deleteContainer = { s: colorSchema, removed: delete globalState.flag };',
      'export const deleteArray = [colorSchema, delete globalState.flag];',
      "export const deleteComputedKey = { [delete globalState.flag ? 'a' : 'b']: colorSchema };",
      'export const freezeContainer = { s: colorSchema, f: Object.freeze(externalObj) };',
      'export const freezeMeta = z.string().meta(Object.freeze(externalObj));',
      'export const spreadMeta = colorSchema.meta(...emptyArgs);',
      'export const spreadMetaDerived = spreadMeta.optional();',
      'export const dynamicMetaArg = colorSchema.meta(dynamicMeta);',
      "export const idMeta = colorSchema.meta({ id: 'global-id' });",
      "export const quotedIdMeta = colorSchema.meta({ 'id': 'global-id' });",
      "export const computedIdMeta = colorSchema.meta({ ['id']: 'global-id' });",
      'export const spreadPropMeta = colorSchema.meta({ ...extraMeta });',
      "export const nestedIdMeta = z.object({ a: z.string().meta({ id: 'global-id' }) });",
      'export const getterObj = z.object({ get a() { sideEffect(); return z.string(); } });',
      'export const setterContainer = { s: colorSchema, set a(v) { sideEffect(v); } };',
    ];
    const source = [
      "import { z } from 'zod';",
      "export const colorSchema = z.enum(['red', 'blue']);",
      ...negativeLines,
    ].join('\n');

    const result = transformSharedZodSource(source, sharedFixtureId, parseFixture);
    expect(result).not.toBeNull();
    const out = result?.code ?? '';
    expect(out).toContain(`export const colorSchema = ${pureIifePrefix}z.enum(['red', 'blue'])))();`);
    for (const line of negativeLines) {
      expect(out, line).toContain(line);
    }
  });

  test('wraps pure Zod static, chain, .describe(), .meta(arg), .shape, and schema container declarations', () => {
    const source = [
      "import { z } from 'zod';",
      "import { recordId, epochMs } from './common.js';",
      "import { baseSchema } from './base.js';",
      "export const colorSchema = z.enum(['red', 'blue']);",
      'export const aSchema = z.object({ id: z.string().min(1), ref: recordId.optional(), at: epochMs.nullable() });',
      'export const bSchema = baseSchema.extend({ extra: z.number() });',
      "export const unionSchema = z.discriminatedUnion('kind', [aSchema, bSchema]);",
      "export const describedSchema = z.string().describe('doc');",
      "export const metaSchema = z.string().meta({ title: 'T' });",
      'export const shapeUnwrapSchema = aSchema.shape.ref.unwrap();',
      'export const RECORD_SCHEMAS = { a: aSchema, b: bSchema };',
      'export const recordNotSchema = RECORD_SCHEMAS.trim();',
    ].join('\n');

    const result = transformSharedZodSource(source, sharedFixtureId, parseFixture);
    expect(result).not.toBeNull();
    const out = result?.code ?? '';
    expect(out).not.toContain('__cairnLazyZod');
    expect(out).not.toContain('cairn-lazy-zod');
    for (const name of [
      'colorSchema',
      'aSchema',
      'bSchema',
      'unionSchema',
      'describedSchema',
      'metaSchema',
      'shapeUnwrapSchema',
      'RECORD_SCHEMAS',
    ]) {
      expect(out, name).toContain(`export const ${name} = ${pureIifePrefix}`);
    }
    expect(out).toContain('export const recordNotSchema = RECORD_SCHEMAS.trim();');
  });

  test('preserves native Zod v4 toJSONSchema(), .describe(), .meta(), and .constructor parity', async () => {
    const zodPath = realpathSync(resolve(WEB_ROOT, '../../packages/shared/node_modules/zod/index.js'));
    const zodModule = (await import(pathToFileURL(zodPath).href)) as {
      z: {
        ZodObject: unknown;
        toJSONSchema: (
          schema: unknown,
          params?: { unrepresentable?: 'throw' | 'any' },
        ) => Record<string, unknown>;
      };
    };
    const { z } = zodModule;

    const machineJson = z.toJSONSchema(RECORD_SCHEMAS.machine, { unrepresentable: 'any' });
    expect(machineJson.type).toBe('object');
    expect(RECORD_SCHEMAS.machine.constructor).toBe(z.ZodObject);

    const permJson = z.toJSONSchema(desktopPermissionStateSchema, { unrepresentable: 'any' });
    expect(permJson).toBeDefined();

    const saveMemoryJson = z.toJSONSchema(memoryToolParamsSchemas.save_memory, {
      unrepresentable: 'any',
    });
    const saveProps = saveMemoryJson.properties as Record<string, Record<string, unknown>>;
    expect(typeof saveProps.scope?.description).toBe('string');
    expect((saveProps.scope?.description as string).length).toBeGreaterThan(0);
    expect(typeof saveProps.file?.description).toBe('string');
    expect((saveProps.file?.description as string).length).toBeGreaterThan(0);
    expect(typeof saveProps.content?.description).toBe('string');
    expect((saveProps.content?.description as string).length).toBeGreaterThan(0);

    const synthetic = [
      "import { z } from 'zod';",
      "export const preSchema = z.preprocess((v) => v, z.enum(['granted', 'denied']));",
      "export const descSchema = z.string().describe('outer-doc');",
      "export const metaSchema = z.string().meta({ title: 'MetaTitle' });",
      'export const objSchema = z.object({ perm: preSchema, desc: descSchema });',
    ].join('\n');
    const transformed = transformSharedZodSource(synthetic, sharedFixtureId, parseFixture);
    expect(transformed).not.toBeNull();
    const runnable = (transformed?.code ?? '')
      .replace(/^import\s+\{\s*z\s*\}\s+from\s+['"]zod['"];\n/, '')
      .replaceAll('export const ', 'const ');
    const evaluated = runInNewContext(
      `(() => {\n${runnable}\nreturn { preSchema, descSchema, metaSchema, objSchema };\n})()`,
      { z },
    ) as {
      preSchema: unknown;
      descSchema: unknown;
      metaSchema: unknown;
      objSchema: { constructor: unknown };
    };
    expect(evaluated.objSchema.constructor).toBe(z.ZodObject);
    expect(z.toJSONSchema(evaluated.preSchema, { unrepresentable: 'any' })).toBeDefined();
    expect(z.toJSONSchema(evaluated.descSchema, { unrepresentable: 'any' }).description).toBe(
      'outer-doc',
    );
    expect(z.toJSONSchema(evaluated.metaSchema, { unrepresentable: 'any' }).title).toBe(
      'MetaTitle',
    );
    const objJson = z.toJSONSchema(evaluated.objSchema, { unrepresentable: 'any' });
    const objProps = objJson.properties as Record<string, Record<string, unknown>>;
    expect(objProps.desc?.description).toBe('outer-doc');
  });
});
