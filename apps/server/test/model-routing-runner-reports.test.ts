import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { getModelRouting } from '../src/services/providers/model-routing.js';
import { bootServer, insertMachine } from './helpers.js';

describe('model routing follows the runner', () => {
  it('routes claude by the live inventory, and drops it when claude is not installed', () => {
    const s = bootServer();
    const claude = (
      installState: 'available' | 'not_found',
      models?: { id: string; name: string }[],
    ) =>
      ({
        mcpServers: [],
        skills: [],
        runtimes: [
          {
            runtime: 'claude',
            installState,
            installable: true,
            authState: 'logged_in',
            probedAt: 1,
            ...(models !== undefined ? { models } : {}),
          },
        ],
      }) satisfies MachineCapabilities;
    insertMachine(s, {
      name: 'live',
      capabilities: claude('available', [{ id: 'opus', name: 'Opus' }]),
    });
    insertMachine(s, {
      name: 'gone',
      capabilities: claude('not_found'),
      claudeCodeReport: { installed: true, hostname: 'gone', models: [] },
    });
    const anthropic = getModelRouting(s.db, s.team.id).connections.filter(
      (c) => c.vendor === 'anthropic',
    );
    expect(anthropic.map((c) => c.models)).toEqual([['claude-opus-5-5']]);
    s.dispose();
  });

  it('offers devin and antigravity only with the models the runner reported', () => {
    const s = bootServer();
    insertMachine(s, {
      name: 'free',
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: { installed: true, models: [{ id: 'swe-1-6-slow', name: 'SWE-1.6 Slow' }] },
      },
    });
    insertMachine(s, {
      name: 'agy-no-models',
      capabilities: { mcpServers: [], skills: [], antigravity: { installed: true } },
    });
    const { connections } = getModelRouting(s.db, s.team.id);
    expect(connections.find((c) => c.vendor === 'devin')?.models).toEqual(['swe-1-6-slow']);
    expect(connections.some((c) => c.vendor === 'antigravity')).toBe(false);
    s.dispose();
  });
});
