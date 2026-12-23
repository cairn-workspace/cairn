import { existsSync, readFileSync } from 'node:fs';
import { afterAll, describe, expect, test } from 'vitest';
import { createProvider } from '../src/services/providers/providers.js';
import {
  anthropicCoordinatorChoice,
  defaultCoordinatorChoice,
  defaultCoordinatorRule,
  keylessEndpoint,
  resolveRuleProvider,
  ruleRow,
  servingProviders,
  storedRuleRow,
  subscriptionModelUsable,
} from '../src/services/providers/routing-defaults.js';
import { upsertRoutingRule } from '../src/services/providers/routing-settings-store.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

describe('providers/routing-defaults (#6315)', () => {
  test('splits routing-rules.ts into focused acyclic modules', () => {
    const source = readFileSync(
      new URL('../src/services/providers/routing-rules.ts', import.meta.url),
      'utf8',
    );
    expect(source.split('\n').length).toBeLessThanOrEqual(350);
    expect(
      existsSync(new URL('../src/services/providers/routing-defaults.ts', import.meta.url)),
    ).toBe(true);
    expect(
      existsSync(new URL('../src/services/providers/routing-settings-store.ts', import.meta.url)),
    ).toBe(true);
  });

  test('resolves keyless endpoints and default coordinator choice when an Anthropic key is configured', () => {
    expect(keylessEndpoint('ollama')).toBe(true);
    expect(keylessEndpoint('anthropic')).toBe(false);

    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    expect(storedRuleRow(s.db, s.team.id, 'coordinator')).toBeNull();
    expect(ruleRow(s.db, s.team.id, 'coordinator')).toBeNull();
    expect(defaultCoordinatorChoice(s.db, s.team.id)).toBeNull();
    expect(defaultCoordinatorRule(s.db, s.team.id)).toBeNull();
    expect(subscriptionModelUsable(s.db, s.team.id, 'anthropic')).toBe(false);

    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'anthropic',
          label: 'Anthropic',
          baseUrl: 'https://api.anthropic.com',
          api: 'anthropic-messages',
          apiKey: 'sk-ant-test-key',
          models: [
            { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
            { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
          ],
        },
      },
    );

    const served = servingProviders(s.db, s.team.id, 'claude-haiku-4-5');
    expect(served.some((entry) => entry.providerId === 'anthropic' && entry.runnable)).toBe(true);

    const antChoice = anthropicCoordinatorChoice(s.db, s.team.id);
    expect(antChoice?.provider).toBe('anthropic');
    expect(antChoice?.modelId).toBe('claude-haiku-4-5');

    const defChoice = defaultCoordinatorChoice(s.db, s.team.id);
    expect(defChoice?.provider).toBe('anthropic');
    expect(defChoice?.modelId).toBe('claude-haiku-4-5');

    const defRule = defaultCoordinatorRule(s.db, s.team.id);
    expect(defRule).not.toBeNull();
    expect(defRule?.provider).toBe('anthropic');
    expect(defRule?.modelId).toBe('claude-haiku-4-5');

    upsertRoutingRule(s.db, s.team.id, 'coordinator', {
      provider: 'pi',
      modelId: 'claude-haiku-4-5',
    });
    const stored = storedRuleRow(s.db, s.team.id, 'coordinator');
    expect(stored).not.toBeNull();
    const resolved = resolveRuleProvider(s.db, stored!);
    expect(resolved.provider).toBe('anthropic');
  });
});
