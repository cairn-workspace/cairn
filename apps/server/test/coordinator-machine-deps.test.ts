import { conversationStreamEventSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { coordinatorMachineDeps } from '../src/services/coordinator/coordinator-machine-deps.js';
import { upsertChiefRow } from '../src/services/machines/machine-deps.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

describe('coordinatorMachineDeps', () => {
  test('carries box and deferred workspacesDir into the coordinator machine deps', () => {
    let workspace = '/first/workspaces';
    const deps = coordinatorMachineDeps({
      ...toolDeps(),
      workspacesDirOf: () => workspace,
    });
    expect(deps.box).toBe(H.s.secretBox);
    expect(deps.db).toBe(H.s.db);
    expect(deps.workspacesDir).toBe('/first/workspaces');
    workspace = '/second/workspaces';
    expect(deps.workspacesDir).toBe('/second/workspaces');
  });

  test('upsertChiefRow forwards tokenUsage only when provided', () => {
    const published: unknown[] = [];
    const unsub = H.s.convHub.subscribe(H.threadId, {
      send: async (event: object) => {
        published.push(event);
      },
    });
    try {
      const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 };
      upsertChiefRow(
        { db: H.s.db, convHub: H.s.convHub },
        {
          id: 'chief-msg-with-usage',
          threadId: H.threadId,
          role: 'assistant',
          content: [{ type: 'text', text: 'with usage' }],
          createdAt: 1000,
          tokenUsage: usage,
        },
      );
      upsertChiefRow(
        { db: H.s.db, convHub: H.s.convHub },
        {
          id: 'chief-msg-without-usage',
          threadId: H.threadId,
          role: 'assistant',
          content: [{ type: 'text', text: 'without usage' }],
          createdAt: 1001,
        },
      );
      const events = published.map((raw) => conversationStreamEventSchema.parse(raw));
      expect(events).toHaveLength(2);
      const [first, second] = events;
      if (first?.type !== 'message' || second?.type !== 'message') {
        throw new Error('expected message events');
      }
      expect(first.message.tokenUsage).toEqual(usage);
      expect('tokenUsage' in second.message).toBe(false);
    } finally {
      unsub();
    }
  });
});
