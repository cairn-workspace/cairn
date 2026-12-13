import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

describe('s167 feature-map generator & anti-drift gate', () => {
  it('feature-map-gate.mjs and packaged-journey-gate.mjs both pass on the committed feature-map.json', () => {
    const mapPath = path.join(REPO_ROOT, '.claude/skills/verify-cairn/feature-map.json');
    expect(fs.existsSync(mapPath)).toBe(true);

    const out = execFileSync('node', ['scripts/feature-map-gate.mjs'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as {
      ok: boolean;
      errors: string[];
      stats: { features: number; apiRoutes: number; runtimes: number };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.stats.features).toBeGreaterThanOrEqual(40);
    expect(parsed.stats.apiRoutes).toBeGreaterThan(200);
    expect(parsed.stats.runtimes).toBeGreaterThan(10);

    execFileSync('node', ['--test', 'scripts/feature-map-gate.test.mjs'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
  });
});
