import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { defaultSessionChoice } from '../src/services/routing-rules.js';
import { bootServer, insertMachine } from './helpers.js';

describe('default session model follows the runner', () => {
  it('picks a devin model the runner reported', () => {
    const s = bootServer();
    insertMachine(s, {
      name: 'free-account',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          devin: {
            activeAccountId: 'a',
            accounts: [{ id: 'a', label: 'a', state: 'signed-in', paused: false }],
            scope: 'multi_account',
          },
        },
        devin: { installed: true, models: [{ id: 'swe-1-6-slow', name: 'SWE-1.6 Slow' }] },
      },
    });
    expect(defaultSessionChoice(s.db, s.team.id)).toMatchObject({
      provider: 'devin',
      modelId: 'swe-1-6-slow',
    });
    s.dispose();
  });
});
