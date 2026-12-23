#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateFeatureMap } from './generate-feature-map.mjs';

export function evaluateFeatureMap(cwd) {
  const map = generateFeatureMap(cwd);
  const uncovered = map.features
    .filter((f) => {
      const c = f?.checks ?? {};
      const total =
        (c.e2e?.length ?? 0) +
        (c.eval?.length ?? 0) +
        (c.journeys?.length ?? 0) +
        (c.vp?.length ?? 0) +
        (c.unit?.length ?? 0);
      return total === 0;
    })
    .map((f) => f.id);
  const errors =
    uncovered.length > 0
      ? [`Uncovered features (${uncovered.length}): ${uncovered.join(', ')}`]
      : [];
  return { ok: errors.length === 0, errors, uncovered, stats: map.stats };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = evaluateFeatureMap(process.cwd());
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
