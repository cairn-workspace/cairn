#!/usr/bin/env node
// Derives the list of screens an interface inventory must capture, from apps/web/src:
// every Dialog / Sheet / Popover surface and every route that renders a page.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEB_SRC = fileURLToPath(new URL('../../../../apps/web/src', import.meta.url));

// Roots open a surface; a content tag counts only when its root is not in the same component
// (a Popover anchored from another component renders only the content).
const ROOTS = {
  Dialog: 'dialog',
  AlertDialog: 'dialog',
  DialogShell: 'dialog',
  AlertDialogShell: 'dialog',
  'DialogPrimitive.Root': 'dialog',
  Sheet: 'sheet',
  Drawer: 'sheet',
  Popover: 'popover',
  'PopoverPrimitive.Root': 'popover',
  HoverCard: 'popover',
  PreviewCard: 'popover',
};
const CONTENTS = {
  DialogContent: 'Dialog',
  AlertDialogContent: 'AlertDialog',
  SheetContent: 'Sheet',
  DrawerContent: 'Drawer',
  PopoverContent: 'Popover',
  HoverCardContent: 'HoverCard',
  PreviewCardContent: 'PreviewCard',
};

const FROZEN_PHONE_SURFACES = new Set([
  'board/app-sidebar.tsx:AppSidebar/Dialog',
  'chief/composer-model-chip.tsx:ModelPicker/Dialog',
]);

// The primitives themselves and the /design.html style guide are not product screens.
const skipFile = (rel) =>
  rel.includes('.test.') || rel.startsWith('design/') || rel.startsWith('components/ui/');

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

const DECL =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const TAG = /(?<![\w.$])<([A-Z]\w*(?:\.[A-Z]\w*)?)(?=[\s/>])/g;
const isComponent = (name) => /^[A-Z]/.test(name) && /[a-z]/.test(name);

// Product source with comments blanked, for the "is it rendered anywhere" check.
function productText(src) {
  return sourceFiles(src)
    .filter((file) => !skipFile(relative(src, file)))
    .map((file) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))
    .join('\n');
}

function components(src) {
  const list = [];
  const all = productText(src);
  for (const file of sourceFiles(src)) {
    const rel = relative(src, file);
    if (!rel.endsWith('.tsx') || skipFile(rel)) continue;
    const text = readFileSync(file, 'utf8');
    const decls = [...text.matchAll(DECL)].map((m) => ({ name: m[1], at: m.index }));
    decls.forEach((decl, i) => {
      if (!isComponent(decl.name)) return;
      const body = text.slice(decl.at, decls[i + 1]?.at ?? text.length);
      const params = body.slice(body.indexOf('('), body.indexOf(')') + 1);
      // A component no product code names (only its own declaration) never renders.
      const uses = all.match(new RegExp(`(?<![\\w$])${decl.name}(?![\\w$])`, 'g'))?.length ?? 0;
      if (uses < 2) return;
      list.push({
        file: rel,
        name: decl.name,
        tags: [...body.matchAll(TAG)].map((m) => m[1]),
        takesTitle: /[{,]\s*title\s*[,}=:]/.test(params),
      });
    });
  }
  return list;
}

// A wrapper is a shared shell (it takes the title from its caller, like DeleteConfirm or
// RouteDialog): each place that renders it is its own surface, the wrapper itself is not.
function surfaceTags(comp, wrappers) {
  const roots = comp.tags.filter((tag) => tag in ROOTS || wrappers.has(tag));
  const contents = comp.tags.filter((tag) => tag in CONTENTS && !comp.tags.includes(CONTENTS[tag]));
  return [...roots, ...contents];
}

export function deriveSurfaces(src = WEB_SRC) {
  const comps = components(src);
  const wrappers = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const comp of comps) {
      if (wrappers.has(comp.name) || !comp.takesTitle) continue;
      if (surfaceTags(comp, wrappers).length === 0) continue;
      wrappers.add(comp.name);
      grew = true;
    }
  }
  const surfaces = [];
  for (const comp of comps) {
    if (wrappers.has(comp.name)) continue;
    const tags = surfaceTags(comp, wrappers);
    const seen = {};
    for (const tag of tags) {
      const n = (seen[tag] = (seen[tag] ?? 0) + 1);
      const many = tags.filter((t) => t === tag).length > 1;
      const family = wrappers.has(tag) ? 'wrapped' : (ROOTS[tag] ?? ROOTS[CONTENTS[tag]]);
      surfaces.push({
        id: `${comp.file}:${comp.name}/${tag}${many ? `#${n}` : ''}`,
        kind: family,
        files: [comp.file],
        component: comp.name,
      });
    }
  }
  return {
    surfaces: surfaces.filter((surface) => !FROZEN_PHONE_SURFACES.has(surface.id)),
    routes: deriveRoutes(src, comps),
    wrappers: [...wrappers].sort(),
  };
}

function stringConsts(src) {
  const consts = {};
  for (const file of sourceFiles(src)) {
    for (const m of readFileSync(file, 'utf8').matchAll(/export const ([A-Z_]+) = '([^']*)'/g))
      consts[m[1]] = m[2];
  }
  return consts;
}

// Routes come from the router in App.tsx. A route whose element only redirects shows no
// screen of its own; the settings route expands to one route per section. Each route carries the
// files that draw it: the module declaring its element (a lazy `const X = …Lazy(() => import('./x.js'))`
// lives in the module it imports), and for a settings section the Settings window and the section's page.
export function deriveRoutes(src = WEB_SRC, comps = components(src)) {
  const fileOf = (name) => {
    const found = comps.filter((c) => c.name === name).map((c) => c.file);
    for (const file of found) {
      const text = readFileSync(join(src, file), 'utf8');
      const lazy = new RegExp(`const ${name} = \\w*[Ll]azy\\([\\s\\S]{0,200}?import\\('([^']+)'\\)`).exec(text);
      if (lazy === null) return file;
    }
    for (const file of found) {
      const text = readFileSync(join(src, file), 'utf8');
      const lazy = new RegExp(`const ${name} = \\w*[Ll]azy\\([\\s\\S]{0,200}?import\\('([^']+)'\\)`).exec(text);
      return relative(src, join(src, dirname(file), lazy[1])).replace(/\.js$/, '.tsx');
    }
    return 'App.tsx';
  };
  const settingsFile = fileOf('SettingsDialog');
  const settingsText = readFileSync(join(src, settingsFile), 'utf8');
  const sectionFile = (id) => {
    const m = new RegExp(`id: '${id}',[\\s\\S]{0,1500}?element: \\(\\) => <([A-Z]\\w*)`).exec(settingsText);
    return m === null ? null : fileOf(m[1]);
  };
  const app = readFileSync(join(src, 'App.tsx'), 'utf8');
  const consts = stringConsts(src);
  const sections = /SETTINGS_SECTION_IDS = \[([^\]]*)\]/
    .exec(readFileSync(join(src, 'settings/settings-href.ts'), 'utf8'))[1]
    .match(/'[^']+'/g)
    .map((s) => s.slice(1, -1));
  const resolve = (expr) => {
    expr = expr.trim();
    if (/^'.*'$/.test(expr)) return expr.slice(1, -1);
    if (expr.startsWith('`'))
      return expr.slice(1, -1).replace(/\$\{(\w+)\}/g, (_, name) => consts[name] ?? `{${name}}`);
    return consts[expr] ?? `{${expr}}`;
  };
  const routes = [];
  const ROUTE = /path:\s*('[^']*'|`[^`]*`|[A-Z_]+),\s*element:\s*(?=(null|\(?[\s\S]{0,240}))/g;
  const FRAMES = new Set(['Suspense', 'RouteBoundary', 'DelayedRouteFrame']);
  const routeOf = (path, element, files = [fileOf(element)]) => ({
    id: `route:${path}`,
    kind: 'route',
    path,
    element,
    files,
  });
  for (const m of app.matchAll(ROUTE)) {
    const path = resolve(m[1]);
    const element =
      m[2] === 'null' ? null : ([...m[2].matchAll(TAG)].find((t) => !FRAMES.has(t[1]))?.[1] ?? null);
    if (element === 'Navigate' || element?.endsWith('Redirect')) continue;
    if (element === null) {
      if (path.startsWith('/app/settings/'))
        for (const s of sections)
          routes.push(
            routeOf(
              `/app/settings/${s}`,
              'SettingsDialog',
              [settingsFile, sectionFile(s)].filter((f) => f !== null),
            ),
          );
      continue;
    }
    routes.push(routeOf(path, element));
  }
  return routes;
}

export function allScreens(src = WEB_SRC) {
  const { surfaces, routes } = deriveSurfaces(src);
  return [...surfaces, ...routes];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { surfaces, routes, wrappers } = deriveSurfaces();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ surfaces, routes, wrappers }, null, 1));
  } else {
    for (const s of [...surfaces, ...routes]) console.log(`${s.kind.padEnd(8)} ${s.id}`);
    console.log(`\n${surfaces.length} surfaces, ${routes.length} routes; wrappers: ${wrappers.join(', ')}`);
  }
}
