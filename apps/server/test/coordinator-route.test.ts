import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine as machineTable, routingRule } from '../src/db/schema.js';
import {
  coordinatorRoute,
  coordinatorRouteVerdict,
} from '../src/services/coordinator/coordinator-route.js';
import { createProvider } from '../src/services/providers/providers.js';
import { bootServer, issueApiKey, type TestServer } from './helpers.js';

const BYOK_KEY = 'sk-ant-api-test-byok';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

interface World {
  s: TestServer;
  teamId: string;
  machineId: string;
}

async function world(): Promise<World> {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  const key = await issueApiKey(s);
  await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId, name: 'route-mbp', cliVersion: '9.9.9' })),
  });
  const machineId = s.db.select().from(machineTable).get()!.id;
  return { s, teamId, machineId };
}

function addAnthropicKey(w: World, providerId = 'anthropic', apiKey: string | null = BYOK_KEY) {
  createProvider(
    { db: w.s.db, box: w.s.secretBox },
    {
      teamId: w.teamId,
      body: {
        providerId,
        label: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        ...(apiKey !== null ? { apiKey } : {}),
        models: [
          { id: 'claude-sonnet-5-5', name: 'Sonnet' },
          { id: 'claude-haiku-5-5', name: 'Haiku' },
        ],
      },
      createdBy: w.s.user.id,
    },
  );
}

describe('the coordinator route (D70 C5, now read from the coordinator routing rule)', () => {
  test('coordinatorRoute: a keyed Anthropic provider is the default route and writes no rule', async () => {
    const w = await world();
    addAnthropicKey(w);
    expect(coordinatorRoute(w.s.db, w.teamId)).toMatchObject({ provider: 'anthropic' });
    expect(
      w.s.db.select().from(routingRule).where(eq(routingRule.use, 'coordinator')).all(),
    ).toEqual([]);
  });

  test('refuses a pi coordinator rule whose provider has no API key', async () => {
    const w = await world();
    addAnthropicKey(w, 'anthropic', null);
    const now = Date.now();
    w.s.db
      .insert(routingRule)
      .values({
        id: 'rule-no-key',
        teamId: w.teamId,
        use: 'coordinator',
        provider: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(coordinatorRouteVerdict(w.s.db, w.teamId)).toMatchObject({
      refusal: 'rule-provider-has-no-key',
    });
    expect(coordinatorRoute(w.s.db, w.teamId)).toBeNull();
  });

  test('accepts a non-acp harness runtime coordinator rule and refuses acp', async () => {
    const w = await world();
    const now = Date.now();
    w.s.db
      .insert(routingRule)
      .values({
        id: 'rule-harness',
        teamId: w.teamId,
        use: 'coordinator',
        provider: 'claude',
        modelId: 'claude-sonnet-5-5',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(coordinatorRouteVerdict(w.s.db, w.teamId)).toMatchObject({
      rule: { provider: 'claude' },
    });
    expect(coordinatorRoute(w.s.db, w.teamId)).toMatchObject({ provider: 'claude' });

    w.s.db
      .update(routingRule)
      .set({ provider: 'acp' })
      .where(eq(routingRule.id, 'rule-harness'))
      .run();

    expect(coordinatorRouteVerdict(w.s.db, w.teamId)).toMatchObject({
      refusal: 'rule-provider-missing',
    });
    expect(coordinatorRoute(w.s.db, w.teamId)).toBeNull();
  });
});
