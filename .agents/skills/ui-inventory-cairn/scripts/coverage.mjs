#!/usr/bin/env node
// Fails when an inventory has no capture for a screen the code can show.
//   node coverage.mjs <inventory dir>
// Screens come from surfaces.mjs (every Dialog / Sheet / Popover surface and every page route in
// apps/web/src). A screen is captured when a recipe that covers it has a result in
// <dir>/results.json without an error and its screenshot is on disk, or when a recipe marks it
// `unreachable` and the code fact it pins (`pin.text` in `pin.file`) still holds.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RECIPES } from './recipes.mjs';
import { allScreens, WEB_SRC } from './surfaces.mjs';

const SUFFIX = { '1440-light': '', '1440-dark': '--1440-dark', '390-light': '--390-light', '390-dark': '--390-dark' };

export function checkCoverage(dir, { src = WEB_SRC, recipes = RECIPES } = {}) {
  const screens = allScreens(src);
  const ids = new Set(screens.map((s) => s.id));
  const file = join(dir, 'results.json');
  const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const captured = new Set(
    results
      .filter((r) => r.error === undefined)
      .filter((r) => existsSync(join(dir, `${r.id}${SUFFIX[r.variant ?? '1440-light']}.png`)))
      .map((r) => r.id),
  );
  const pinHolds = ({ pin }) => {
    const file = join(src, pin.file);
    return existsSync(file) && readFileSync(file, 'utf8').includes(pin.text);
  };
  const unreachable = recipes.filter((r) => r.unreachable !== undefined);
  const brokenPins = unreachable.filter((r) => !pinHolds(r.unreachable)).map((r) => r.id);
  const covered = new Set();
  for (const recipe of recipes) {
    const counts = recipe.unreachable === undefined ? captured.has(recipe.id) : pinHolds(recipe.unreachable);
    if (counts) for (const id of recipe.covers ?? []) covered.add(id);
  }
  const missing = screens.filter((s) => !covered.has(s.id));
  const stale = recipes.flatMap((r) =>
    (r.covers ?? []).filter((id) => !ids.has(id)).map((id) => ({ recipe: r.id, id })),
  );
  const uncaptured = recipes
    .filter((r) => r.unreachable === undefined && !captured.has(r.id))
    .map((r) => r.id);
  return {
    ok: missing.length === 0 && stale.length === 0 && brokenPins.length === 0,
    screens,
    missing,
    stale,
    brokenPins,
    unreachable: unreachable.map((r) => ({ id: r.id, why: r.unreachable.why })),
    uncaptured,
  };
}

export function printCoverage({ ok, screens, missing, stale, brokenPins, unreachable, uncaptured }) {
  console.log(`\ncoverage: ${screens.length - missing.length}/${screens.length} screens captured`);
  for (const s of missing) console.log(`  MISSING  ${s.id}`);
  for (const s of stale) console.log(`  STALE    ${s.recipe} covers ${s.id}, which the code no longer has`);
  for (const id of brokenPins)
    console.log(`  PIN GONE ${id} is marked unreachable, but its pinned code changed: capture it`);
  for (const u of unreachable) console.log(`  UNREACHABLE ${u.id}: ${u.why}`);
  if (uncaptured.length > 0) console.log(`  recipes without a capture: ${uncaptured.join(', ')}`);
  console.log(ok ? 'coverage OK' : 'coverage FAILED: capture the missing screens; a "not reached" list is not coverage');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error('usage: node coverage.mjs <inventory dir>');
  const report = checkCoverage(dir);
  printCoverage(report);
  process.exitCode = report.ok ? 0 : 1;
}
