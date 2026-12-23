import { afterAll, describe, expect, test } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import {
  clearTeamRuleMachinePins,
  listRoutingSettings,
  upsertRoutingRule,
  upsertWorkPolicy,
} from '../src/services/providers/routing-settings-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

describe('providers/routing-settings-store (#6315)', () => {
  test('creates, updates with optimistic concurrency, clears machine pins, and persists work policies', () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    const initial = listRoutingSettings(s.db, s.team.id);
    expect(initial.rules).toEqual([]);
    expect(initial.coordinatorDefault?.reason).toBe('none');

    expect(() =>
      upsertRoutingRule(s.db, s.team.id, 'coordinator', { provider: 'anthropic' }),
    ).toThrow(HttpError);

    const machineId = insertMachine(s);
    const created = upsertRoutingRule(s.db, s.team.id, 'coordinator', {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      machineId,
    });
    expect(created.provider).toBe('anthropic');
    expect(created.modelId).toBe('claude-sonnet-4-5');
    expect(created.machineId).toBe(machineId);

    expect(() =>
      upsertRoutingRule(s.db, s.team.id, 'coordinator', {
        modelId: 'claude-haiku-4-5',
        expectedUpdatedAt: created.updatedAt - 1,
      }),
    ).toThrow(HttpError);

    const updated = upsertRoutingRule(s.db, s.team.id, 'coordinator', {
      modelId: 'claude-haiku-4-5',
      expectedUpdatedAt: created.updatedAt,
    });
    expect(updated.modelId).toBe('claude-haiku-4-5');

    clearTeamRuleMachinePins(s.db, s.team.id);
    const afterClear = listRoutingSettings(s.db, s.team.id);
    expect(afterClear.rules).toHaveLength(1);
    expect(afterClear.rules[0]?.machineId).toBeNull();
    expect(afterClear.coordinatorDefault).toBeUndefined();

    const policy = upsertWorkPolicy(s.db, s.team.id, 'session', {
      skillsAllowlist: ['skill-a'],
      defaultSkill: 'skill-a',
      secrets: ['API_KEY'],
    });
    expect(policy.use).toBe('session');
    expect(policy.skillsAllowlist).toEqual(['skill-a']);
    expect(policy.defaultSkill).toBe('skill-a');
    expect(policy.secrets).toEqual(['API_KEY']);

    const policyUpdated = upsertWorkPolicy(s.db, s.team.id, 'session', {
      defaultSkill: null,
    });
    expect(policyUpdated.defaultSkill).toBeNull();
    expect(policyUpdated.skillsAllowlist).toEqual(['skill-a']);
  });
});
