import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { provider as providerTable } from '../src/db/schema.js';
import {
  harnessRuntimeForProvider,
  harnessRuntimeForTeamProvider,
} from '../src/services/dispatch-eligibility.js';
import { bootServer } from './helpers.js';

describe('dispatch-eligibility fail-closed runtime routing', () => {
  test('never silently falls back non-Pi OAR harnesses to pi, while preserving keyed opencode-go', async () => {
    const s = await bootServer();
    try {
      const now = Date.now();
      for (const h of OAR_MANAGED_HARNESSES) {
        if (h.id === 'pi') continue;
        s.db
          .insert(providerTable)
          .values({
            id: `prov-de-${h.id}`,
            teamId: s.team.id,
            providerId: h.id,
            label: h.label,
            api: 'openai-completions',
            baseUrl: 'https://api.example.invalid/v1',
            apiKeyCipher: 'encrypted-test-key',
            compat: {},
            models: [],
            createdBy: s.user.id,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        expect(harnessRuntimeForProvider(h.id)).toBe(h.id);
        expect(harnessRuntimeForTeamProvider(s.db, s.team.id, h.id)).toBe(h.id);
      }

      expect(harnessRuntimeForTeamProvider(s.db, s.team.id, 'opencode-go')).toBe('opencode');

      s.db
        .insert(providerTable)
        .values({
          id: 'prov-de-opencode-go',
          teamId: s.team.id,
          providerId: 'opencode-go',
          label: 'OpenCode Go',
          api: 'openai-completions',
          baseUrl: 'https://api.example.invalid/v1',
          apiKeyCipher: 'encrypted-test-key',
          compat: {},
          models: [],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      expect(harnessRuntimeForTeamProvider(s.db, s.team.id, 'opencode-go')).toBe('pi');
    } finally {
      s.dispose();
    }
  });
});
