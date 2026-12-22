import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as providers from '../src/services/providers/providers.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROVIDERS_DIR = path.resolve(TEST_DIR, '../src/services/providers');

const EXPECTED_MODULES = [
  'provider-harness-sources.ts',
  'provider-model-sources.ts',
  'provider-mutations.ts',
] as const;

describe('providers.ts responsibility split (#6260)', () => {
  it('keeps providers.ts facade <= 100 lines and each extracted domain module <= 450 lines', () => {
    const facadeLines = readFileSync(path.join(PROVIDERS_DIR, 'providers.ts'), 'utf8').split(
      '\n',
    ).length;
    expect(facadeLines).toBeLessThanOrEqual(100);

    for (const file of EXPECTED_MODULES) {
      const lines = readFileSync(path.join(PROVIDERS_DIR, file), 'utf8').split('\n').length;
      expect(lines, `${file} exceeds 450 lines`).toBeLessThanOrEqual(450);
    }
  });

  it('preserves all production public runtime exports from providers.ts', () => {
    const expected = [
      'createProvider',
      'deleteProvider',
      'getModelSources',
      'getProvidersEnvelope',
      'listActiveTeamMachines',
      'listVendorModelSources',
      'openProviderKey',
      'readSubscriptionModels',
      'taskRunnableSources',
      'updateProvider',
      'writeProviderOrder',
      'writeSubscriptionModels',
    ] as const;
    for (const name of expected) {
      expect(name in providers, `missing export ${name}`).toBe(true);
    }
  });
});
