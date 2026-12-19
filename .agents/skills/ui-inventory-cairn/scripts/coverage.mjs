#!/usr/bin/env node
// Fails when an inventory has no current capture for a screen the code can show.
//   node coverage.mjs <inventory dir>
// Screens come from surfaces.mjs (every Dialog / Sheet / Popover surface and every page route in
// apps/web/src). A screen is captured when a recipe that covers it has a result in
// <dir>/results.json without an error and its screenshot is on disk. Every recipe is shot at each of
// its variants (all four unless it lists `variants`); a variant without a good shot fails as UNSHOT.
// A screenshot older than a source file that draws it (the screens its recipe covers, and the page
// its URL opens) shows code that has since changed: it fails as OUTDATED.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RECIPES } from './recipes.mjs';
import { allScreens, WEB_SRC } from './surfaces.mjs';

export const SUFFIX = {
  '1440-light': '',
  '1440-dark': '--1440-dark',
  '800-light': '--800-light',
  '800-dark': '--800-dark',
};

export function checkCoverage(dir, { src = WEB_SRC, recipes = RECIPES } = {}) {
  const screens = allScreens(src);
  const byId = new Map(screens.map((s) => [s.id, s]));
  const file = join(dir, 'results.json');
  const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const shots = results
    .filter((r) => r.error === undefined)
    .map((r) => ({ ...r, png: join(dir, `${r.id}${SUFFIX[r.variant ?? '1440-light']}.png`) }))
    .filter((r) => existsSync(r.png));
  const captured = new Set(shots.map((r) => r.id));
  const covered = new Set();
  for (const recipe of recipes) {
    if (captured.has(recipe.id)) for (const id of recipe.covers ?? []) covered.add(id);
  }
  const missing = screens.filter((s) => !covered.has(s.id));
  const stale = recipes.flatMap((r) =>
    (r.covers ?? []).filter((id) => !byId.has(id)).map((id) => ({ recipe: r.id, id })),
  );
  const recipeOf = new Map(recipes.map((r) => [r.id, r]));
  const routes = screens.filter((s) => s.kind === 'route');
  const mtime = (rel) => statSync(join(src, rel)).mtimeMs;
  const outdated = [];
  for (const shot of shots) {
    const recipe = recipeOf.get(shot.id);
    const page = recipe === undefined ? undefined : pageRoute(recipe, routes);
    const files = new Set(
      [...(recipe?.covers ?? []), ...(page === undefined ? [] : [page.id])].flatMap(
        (id) => byId.get(id)?.files ?? [],
      ),
    );
    const newer = [...files].filter((rel) => mtime(rel) > statSync(shot.png).mtimeMs);
    if (newer.length > 0)
      outdated.push({ id: shot.id, variant: shot.variant ?? '1440-light', files: newer });
  }
  const uncaptured = recipes.filter((r) => !captured.has(r.id)).map((r) => r.id);
  const good = new Set(shots.map((r) => `${r.id}@${r.variant ?? '1440-light'}`));
  const errorOf = new Map(
    results.filter((r) => r.error !== undefined).map((r) => [`${r.id}@${r.variant ?? '1440-light'}`, r.error]),
  );
  const unshot = recipes
    .filter((r) => captured.has(r.id))
    .flatMap((r) => (r.variants ?? Object.keys(SUFFIX)).map((variant) => ({ id: r.id, variant })))
    .filter((v) => !good.has(`${v.id}@${v.variant}`))
    .map((v) => ({ ...v, error: errorOf.get(`${v.id}@${v.variant}`) ?? 'no capture' }));
  return {
    ok: missing.length === 0 && stale.length === 0 && outdated.length === 0 && unshot.length === 0,
    screens,
    missing,
    stale,
    outdated,
    unshot,
    uncaptured,
  };
}

// The route a recipe's URL opens. A live recipe's URL takes ids from its server; any value
// stands in for them here, since only the path's shape picks the route.
function pageRoute(recipe, routes) {
  const any = new Proxy({}, { get: () => 'x' });
  const url = typeof recipe.url === 'function' ? recipe.url(any) : recipe.url;
  if (typeof url !== 'string') return undefined;
  const path = url.split(/[?#]/)[0];
  return routes.find((r) =>
    new RegExp(`^${r.path.replace(/:\w+/g, '[^/]+')}$`).test(path),
  );
}

export function printCoverage({ ok, screens, missing, stale, outdated, unshot, uncaptured }) {
  console.log(`\ncoverage: ${screens.length - missing.length}/${screens.length} screens captured`);
  for (const s of missing) console.log(`  MISSING  ${s.id}`);
  for (const s of stale) console.log(`  STALE    ${s.recipe} covers ${s.id}, which the code no longer has`);
  for (const o of outdated)
    console.log(`  OUTDATED ${o.id} @ ${o.variant}: older than ${o.files.join(', ')}; capture it again`);
  for (const u of unshot) console.log(`  UNSHOT   ${u.id} @ ${u.variant}: ${u.error}; reach it at this size`);
  if (uncaptured.length > 0) console.log(`  recipes without a capture: ${uncaptured.join(', ')}`);
  console.log(
    ok
      ? 'coverage OK'
      : 'coverage FAILED: capture the missing, unshot and outdated screens; a "not reached" list is not coverage',
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error('usage: node coverage.mjs <inventory dir>');
  const report = checkCoverage(dir);
  printCoverage(report);
  process.exitCode = report.ok ? 0 : 1;
}
