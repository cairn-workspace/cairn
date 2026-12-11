import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, provider, routingRule } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { dispatchOarWorker } from '../src/services/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-credential-route-pi';
const METERED_KEY = ['sk', 'or', 'metered', 'fixture'].join('-');
const MODEL_ID = 'claude-sonnet-5-5';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setMachineToken(s: TestServer, machineId: string, token: string): void {
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
}

function postCredential(s: TestServer, token: string, body: Record<string, unknown>) {
  return s.app.request('/api/machine/oar/credential', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ requestId: `cred-${Math.random().toString(36).slice(2)}`, ...body }),
  });
}

describe('POST /api/machine/oar/credential (pi)', () => {
  test('returns piAgent built from DB providers gated by allowedPiProviderIds for routed model', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const machineId = insertMachine(s, { name: 'runner-pi-cred' });
    const token = 'machine-token-pi-cred';
    setMachineToken(s, machineId, token);
    const detach = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(detach);

    // DB provider that serves the routed model (metered key) - should be allowed for this session.
    s.db
      .insert(provider)
      .values({
        id: 'prov-anthropic-ultra',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'anthropic-ultra',
        label: 'Anthropic Ultra',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        authHeader: true,
        compat: {},
        models: [{ id: MODEL_ID, name: MODEL_ID }],
        apiKeyCipher: s.secretBox.seal(METERED_KEY),
        createdBy: s.user.id,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    // Another metered provider NOT serving this model - should not leak its key.
    s.db
      .insert(provider)
      .values({
        id: 'prov-other',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'other-metered',
        label: 'Other',
        baseUrl: 'https://other.example/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'other-model', name: 'other-model' }],
        apiKeyCipher: s.secretBox.seal('sk-other-secret'),
        createdBy: s.user.id,
        createdAt: 2,
        updatedAt: 2,
      })
      .run();

    s.db
      .insert(routingRule)
      .values({
        id: 'session-rule-pi',
        teamId: s.team.id,
        use: 'session',
        provider: 'anthropic-ultra',
        modelId: MODEL_ID,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Pi task',
      cwd: '/tmp/project',
      clientMessageId: 'cred-pi-1',
    });
    expect(dispatched.session.runtime).toBe('pi');

    const res = await postCredential(s, token, {
      sessionId: dispatched.workerSessionId,
      runEpoch: 1,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      env: Record<string, string>;
      piAgent?: {
        allowedProviderIds: string[];
        providers: Record<string, { apiKey?: string }>;
        auth: Record<string, { type: string; key: string }>;
      };
    };
    expect(body.env).toEqual({});
    expect(body.piAgent).toBeDefined();
    const piAgent = body.piAgent!;
    expect(piAgent.allowedProviderIds).toContain('anthropic-ultra');
    expect(piAgent.allowedProviderIds).not.toContain('other-metered');
    expect(piAgent.auth['anthropic-ultra']).toEqual({ type: 'api_key', key: METERED_KEY });
    expect(piAgent.auth['other-metered']).toBeUndefined();
    expect(piAgent.providers['anthropic-ultra']).toBeDefined();
    expect(piAgent.providers['anthropic-ultra']?.apiKey).toBe(METERED_KEY);
    // other provider present but without key
    expect(piAgent.providers['other-metered']).toBeDefined();
    expect(piAgent.providers['other-metered']?.apiKey).toBeUndefined();
  });
});
