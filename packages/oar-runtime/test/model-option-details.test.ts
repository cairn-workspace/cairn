import { describe, expect, test } from 'vitest';
import { type ManagedRuntimeLike, probeManagedRuntime } from '../src/harnesses/managed-install.js';

describe('probeManagedRuntime model option details (#6836)', () => {
  test('maps OAR serviceTierDetails (in serviceTiers order) and effortDetails onto runtime models', async () => {
    const stubRuntime: ManagedRuntimeLike = {
      id: 'codex',
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/codex',
        version: '0.118.0',
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        account: { email: 'dev@example.com' },
        source: 'test',
      }),
      listModels: async () => ({
        kind: 'ok',
        models: [
          {
            id: 'gpt-6.1-sol',
            displayName: 'GPT-6.1 Sol',
            effortLevels: ['none', 'low', 'high'],
            effortDetails: [
              { id: 'none', displayName: 'Off', description: 'No extra reasoning' },
              { id: 'low', displayName: 'Low', description: 'Fast answers' },
              { id: 'high', displayName: 'High', description: 'Deep reasoning' },
            ],
            serviceTiers: ['fast', 'flex'],
            serviceTierDetails: [
              { id: 'flex', displayName: 'Flex', description: 'Lower cost, slower' },
              { id: 'fast', displayName: 'Fast', description: 'Lower latency' },
            ],
          },
        ],
      }),
    };

    const entry = await probeManagedRuntime('codex', {
      includeModels: true,
      runtimes: { codex: stubRuntime },
    });

    expect(entry.models).toEqual([
      {
        id: 'gpt-6.1-sol',
        name: 'GPT-6.1 Sol',
        thinkingLevels: ['off', 'low', 'high'],
        thinkingDetails: [
          { id: 'off', label: 'Off', description: 'No extra reasoning' },
          { id: 'low', label: 'Low', description: 'Fast answers' },
          { id: 'high', label: 'High', description: 'Deep reasoning' },
        ],
        supportsFastMode: true,
        serviceTierDetails: [
          { id: 'fast', label: 'Fast', description: 'Lower latency' },
          { id: 'flex', label: 'Flex', description: 'Lower cost, slower' },
        ],
      },
    ]);
  });
});
