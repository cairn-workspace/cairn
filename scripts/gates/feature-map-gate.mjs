#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateFeatureMap } from './generate-feature-map.mjs';

export function evaluateFeatureMap(cwd) {
  const map = generateFeatureMap(cwd);
  const uncovered = map.features
    .filter((f) => {
      const c = f?.checks ?? {};
      const total = (c.eval?.length ?? 0) + (c.vp?.length ?? 0) + (c.unit?.length ?? 0);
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
  if (!result.ok) {
    console.error(
      '[feature-map-gate] Register or update the screen entry in apps/nsh/feature-map/map.ts (run `node scripts/testing/nsh-feature-map.mjs list`; see AGENTS.md and docs/ops/verification-3-layer.md; re-run `node scripts/gates/feature-map-gate.mjs`).',
    );
    process.exit(1);
  }
}
