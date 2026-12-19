import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { BRIEF_BACKEND_IDS, BRIEF_CANDIDATES, type BriefBackendId } from '../src/brief-file.js';
import { computeMachineHarnessDrift } from '../src/harness-desired-state.js';
import { OAR_MANAGED_HARNESSES } from '../src/oar-harnesses.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const MANAGED_HARNESS_ID_SET = new Set<string>([
  ...OAR_MANAGED_HARNESSES.map((h) => h.id),
  'claude-code',
]);

const CANONICAL_REGISTRY_FILES = new Set<string>([
  'packages/shared/src/oar-harnesses.ts',
  'packages/shared/src/records/stream.ts',
  'packages/shared/src/records/model-source.ts',
  'packages/shared/src/records/runner-accounts.ts',
  'packages/oar-runtime/src/harness-registry.ts',
]);

const S292_AUDITED_FILES: readonly string[] = [
  'apps/daemon/src/runtime/oar/runner-accounts.ts',
  'apps/server/src/services/providers/automatic-account-switch.ts',
  'apps/server/src/services/machines/runtime-availability.ts',
  'apps/server/src/services/tasks/dispatch-eligibility.ts',
  'apps/server/src/services/coordinator/coordinator-steps.ts',
  'apps/server/src/services/machines/machine-routing.ts',
  'packages/shared/src/brief-file.ts',
  'apps/daemon/src/runtime/oar/presence-capabilities.ts',
  'apps/server/src/services/oar/oar-worker-dispatch.ts',
  'apps/server/src/services/providers/providers.ts',
  'packages/shared/src/harness-desired-state.ts',
  'apps/web/src/components/accounts/account-vendors.ts',
  'apps/web/src/api/claude-accounts.ts',
  'apps/web/src/api/model-routing.ts',
  'apps/web/src/board/first-run-state.tsx',
  'apps/web/src/components/model-identity.tsx',
];

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectSourceFiles(full, out);
    } else if ((name.endsWith('.ts') || name.endsWith('.tsx')) && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function findHardcodedHarnessSubsetArrays(filePath: string, source: string): string[] {
  const rel = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  if (CANONICAL_REGISTRY_FILES.has(rel)) return [];

  const violations: string[] = [];
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');

  const arrayRe = /\[([^[\]]{1,500})\]/g;
  for (const match of stripped.matchAll(arrayRe)) {
    const body = match[1] ?? '';
    const stringLiterals = [...body.matchAll(/['"]([a-z0-9-]+)['"]/g)].map((m) => m[1] ?? '');
    if (stringLiterals.length < 3 || stringLiterals.length >= OAR_MANAGED_HARNESSES.length) {
      continue;
    }
    const distinct = new Set(stringLiterals);
    const harnessHits = [...distinct].filter((s) => MANAGED_HARNESS_ID_SET.has(s));
    if (harnessHits.length >= 3 && harnessHits.length === distinct.size) {
      const line = stripped.slice(0, match.index ?? 0).split('\n').length;
      violations.push(`${rel}:${line} hardcoded harness subset [${harnessHits.join(', ')}]`);
    }
  }
  return violations;
}

describe('s292: unify all 24 harnesses and block hardcoded subsets', () => {
  test('BRIEF_BACKEND_IDS and BRIEF_CANDIDATES cover all 24 OAR_MANAGED_HARNESSES plus claude-code', () => {
    const ids = new Set<string>(BRIEF_BACKEND_IDS);
    expect(ids.has('claude-code')).toBe(true);
    for (const harness of OAR_MANAGED_HARNESSES) {
      expect(ids.has(harness.id), `BRIEF_BACKEND_IDS missing ${harness.id}`).toBe(true);
      const candidates = BRIEF_CANDIDATES[harness.id as BriefBackendId];
      expect(
        candidates?.length ?? 0,
        `BRIEF_CANDIDATES missing entries for ${harness.id}`,
      ).toBeGreaterThan(0);
    }
  });

  test('computeMachineHarnessDrift evaluates all 24 harnesses uniformly via capabilities.runtimes[]', () => {
    for (const harness of OAR_MANAGED_HARNESSES) {
      const drift = computeMachineHarnessDrift(
        {
          capabilities: {
            runtimes: [
              {
                runtime: harness.id,
                installState: 'available',
                version: '1.2.3',
              },
            ],
          },
        },
        { [harness.id]: { version: '1.2.3' } },
      );
      expect(drift).toHaveLength(1);
      expect(drift[0]?.status).toBe('matched');
    }
  });

  test('none of the 16 s292-audited files contain hardcoded 3..23 harness subset arrays', () => {
    const violations: string[] = [];
    for (const rel of S292_AUDITED_FILES) {
      const full = join(REPO_ROOT, rel);
      const source = readFileSync(full, 'utf8');
      violations.push(...findHardcodedHarnessSubsetArrays(full, source));
    }
    expect(violations).toEqual([]);
  });

  test('apps/web/src/api/claude-accounts.ts derives AccountVendor and ProviderRuntime from @cairn/shared', () => {
    const source = readFileSync(join(REPO_ROOT, 'apps/web/src/api/claude-accounts.ts'), 'utf8');
    expect(source).not.toMatch(/export type AccountVendor\s*=\s*'/);
    expect(source).not.toMatch(/export type ProviderRuntime\s*=\s*'/);
  });

  test('apps/web/src/api/model-routing.ts derives SUBSCRIPTION_RUNTIMES from OAR_MANAGED_HARNESSES', () => {
    const source = readFileSync(join(REPO_ROOT, 'apps/web/src/api/model-routing.ts'), 'utf8');
    expect(source).toContain('OAR_MANAGED_HARNESSES');
    expect(source).not.toMatch(/new Set\(\['claude-code',\s*'devin',\s*'antigravity'\]\)/);
  });

  test('no new hardcoded harness subset arrays exist across audited service/runtime/web roots', () => {
    const roots = [
      join(REPO_ROOT, 'packages/shared/src'),
      join(REPO_ROOT, 'apps/daemon/src/runtime/oar'),
      join(REPO_ROOT, 'apps/server/src/services'),
      join(REPO_ROOT, 'apps/web/src/api'),
      join(REPO_ROOT, 'apps/web/src/components/accounts'),
    ];
    const violations: string[] = [];
    for (const root of roots) {
      for (const file of collectSourceFiles(root)) {
        const source = readFileSync(file, 'utf8');
        violations.push(...findHardcodedHarnessSubsetArrays(file, source));
      }
    }
    expect(violations).toEqual([]);
  });
});
