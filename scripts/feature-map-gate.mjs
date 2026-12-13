#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_FEATURE_MAP_REL_PATH,
  extractInventory,
  generateFeatureMap,
} from './generate-feature-map.mjs';

export function evaluateFeatureMap(cwd, options = {}) {
  const mapRelPath = options.mapRelPath ?? DEFAULT_FEATURE_MAP_REL_PATH;
  const strictCoverage = options.strictCoverage === true;
  const mapPath = path.join(cwd, mapRelPath);
  const errors = [];

  if (!fs.existsSync(mapPath)) {
    return {
      ok: false,
      errors: [`Feature map missing at ${mapRelPath}; run: node scripts/generate-feature-map.mjs`],
      uncovered: [],
      stats: null,
    };
  }

  let existingRaw = '';
  let existing = null;
  try {
    existingRaw = fs.readFileSync(mapPath, 'utf8');
    existing = JSON.parse(existingRaw);
  } catch (err) {
    return {
      ok: false,
      errors: [
        `Failed to parse ${mapRelPath}: ${err instanceof Error ? err.message : String(err)}`,
      ],
      uncovered: [],
      stats: null,
    };
  }

  const expected = generateFeatureMap(cwd);
  const expectedRaw = `${JSON.stringify(expected, null, 2)}\n`;
  if (existingRaw !== expectedRaw) {
    errors.push(
      `Feature map drift detected in ${mapRelPath}; regenerate with: node scripts/generate-feature-map.mjs`,
    );
  }

  const inventory = extractInventory(cwd);
  const features = Array.isArray(existing?.features) ? existing.features : [];
  const mappedWeb = new Set(features.flatMap((f) => f?.routes?.web ?? []));
  const mappedApi = new Set(features.flatMap((f) => f?.routes?.api ?? []));
  const mappedTools = new Set(features.flatMap((f) => f?.tools ?? []));
  const mappedRuntimes = new Set(features.flatMap((f) => f?.runtimes ?? []));

  for (const r of inventory.webRoutes) {
    if (!mappedWeb.has(r)) errors.push(`Unmapped web route: ${r}`);
  }
  for (const r of inventory.serverRoutes) {
    if (!mappedApi.has(r.signature)) errors.push(`Unmapped server API route: ${r.signature}`);
  }
  for (const t of [...inventory.coordinatorTools, ...inventory.hostTools]) {
    if (!mappedTools.has(t.name)) errors.push(`Unmapped tool: ${t.name} (${t.source})`);
  }
  for (const rt of inventory.runtimes) {
    if (!mappedRuntimes.has(rt.id)) errors.push(`Unmapped runtime: ${rt.id}`);
  }

  const uncovered = features
    .filter((f) => {
      const c = f?.checks ?? {};
      const total =
        (c.e2e?.length ?? 0) +
        (c.eval?.length ?? 0) +
        (c.journeys?.length ?? 0) +
        (c.vp?.length ?? 0);
      return total === 0;
    })
    .map((f) => f.id);

  if (strictCoverage && uncovered.length > 0) {
    errors.push(`Uncovered features (${uncovered.length}): ${uncovered.join(', ')}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    uncovered,
    stats: expected.stats,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const strictCoverage = process.argv.includes('--strict-coverage');
  const result = evaluateFeatureMap(process.cwd(), { strictCoverage });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
