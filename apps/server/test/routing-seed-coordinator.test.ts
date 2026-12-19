import { describe, expect, test } from 'vitest';
import { routingRule } from '../src/db/schema.js';
import { seedDefaultRouting } from '../src/services/providers/routing-migration.js';
import { listRoutingSettings } from '../src/services/providers/routing-rules.js';
import {
  bootServer,
  insertClaudeSubscription,
  insertMachine,
  subscriptionClaudeReport,
} from './helpers.js';

function coordinatorRules(s: ReturnType<typeof bootServer>) {
  return listRoutingSettings(s.db, s.team.id).rules.filter((rule) => rule.use === 'coordinator');
}

describe('seedDefaultRouting coordinator rule', () => {
  test('a team with no usable model source gets no coordinator rule', () => {
    const s = bootServer();
    insertMachine(s, { claudeCodeReport: null });
    insertMachine(s, {
      claudeCodeReport: { ...subscriptionClaudeReport, auth: { state: 'not-logged-in' } },
    });
    insertMachine(s, { claudeCodeReport: { ...subscriptionClaudeReport, installed: false } });
    expect(seedDefaultRouting(s.db)).toMatchObject({ coordinatorRules: 0 });
    expect(coordinatorRules(s)).toEqual([]);
  });

  test('never seeds a legacy Claude Code coordinator rule at startup and preserves existing rules', () => {
    const s = bootServer();
    insertClaudeSubscription(s);
    insertMachine(s, { claudeCodeReport: subscriptionClaudeReport });
    expect(seedDefaultRouting(s.db)).toMatchObject({ coordinatorRules: 0 });
    expect(coordinatorRules(s)).toEqual([]);

    s.db
      .insert(routingRule)
      .values({
        id: 'existing-coordinator',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'pi',
        modelId: 'my-model',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(seedDefaultRouting(s.db)).toMatchObject({ coordinatorRules: 0 });
    expect(coordinatorRules(s)).toMatchObject([
      { id: 'existing-coordinator', modelId: 'my-model' },
    ]);
  });
});
