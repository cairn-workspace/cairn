import { afterEach, describe, expect, test } from 'vitest';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-single-user-instance';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    authorization: `Bearer ${OWNER_TOKEN}`,
    ...extra,
  };
}

describe('single-user instance mode and singleton aliases (s101)', () => {
  test('exposes GET /api/instance with singleUser: true and the singleton instance record', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const res = await s.app.request('/api/instance', {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      singleUser: boolean;
      instance: { id: string; name: string } | null;
    };
    expect(body.singleUser).toBe(true);
    expect(body.instance?.id).toBe(s.team.id);
  });

  test('resolves singleton aliases (default, self, local, singleton) to s.team.id on team endpoints', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const [
      canonicalRoutingRes,
      defaultRoutingRes,
      canonicalSettingsRes,
      selfSettingsRes,
      canonicalNotificationsRes,
      defaultNotificationsRes,
      localMembersRes,
      singletonRoutingRes,
    ] = await Promise.all([
      s.app.request(`/api/teams/${s.team.id}/model-routing`, { headers: authHeaders() }),
      s.app.request('/api/teams/default/model-routing', { headers: authHeaders() }),
      s.app.request(`/api/teams/${s.team.id}/routing-settings`, { headers: authHeaders() }),
      s.app.request('/api/teams/self/routing-settings', { headers: authHeaders() }),
      s.app.request(`/api/teams/${s.team.id}/notifications`, { headers: authHeaders() }),
      s.app.request('/api/teams/default/notifications', { headers: authHeaders() }),
      s.app.request('/api/teams/local/members', { headers: authHeaders() }),
      s.app.request('/api/teams/singleton/model-routing', { headers: authHeaders() }),
    ]);

    expect(canonicalRoutingRes.status).toBe(200);
    expect(defaultRoutingRes.status).toBe(200);
    expect(await defaultRoutingRes.json()).toEqual(await canonicalRoutingRes.json());

    expect(canonicalSettingsRes.status).toBe(200);
    expect(selfSettingsRes.status).toBe(200);
    expect(await selfSettingsRes.json()).toEqual(await canonicalSettingsRes.json());

    expect(canonicalNotificationsRes.status).toBe(200);
    expect(defaultNotificationsRes.status).toBe(200);
    expect(await defaultNotificationsRes.json()).toEqual(await canonicalNotificationsRes.json());

    expect(localMembersRes.status).toBe(200);
    const members = (await localMembersRes.json()) as Array<{ teamId: string }>;
    expect(members[0]?.teamId).toBe(s.team.id);

    expect(singletonRoutingRes.status).toBe(200);

    const deliveryFailedRes = await s.app.request(
      '/api/teams/default/notifications/nonexistent-entity/delivery-failed',
      {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ deliveryId: 'deliv-1' }),
      },
    );
    // Alias 'default' resolves cleanly to singleton team ID (409 stale delivery, not 404).
    expect(deliveryFailedRes.status).toBe(409);

    const ac = new AbortController();
    const streamRes = await s.app.request('/api/teams/default/stream', {
      headers: authHeaders(),
      signal: ac.signal,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
    ac.abort();
  });

  test('refuses POST /api/teams with 409 in single-user mode and rejects unknown foreign team IDs with 404', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const createRes = await s.app.request('/api/teams', {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'Extra Team' }),
    });
    expect(createRes.status).toBe(409);
    expect(await createRes.text()).toMatch(/single-user mode/i);

    const foreignRes = await s.app.request('/api/teams/foreign-team-999/model-routing', {
      headers: authHeaders(),
    });
    expect(foreignRes.status).toBe(404);
  });

  test('resolves /api/teams/default on providers, machines, and drafts without FK errors or empty lists', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const machineId = insertMachine(s, { name: 'runner-alias-test' });

    const [canonicalMachinesRes, defaultMachinesRes] = await Promise.all([
      s.app.request(`/api/teams/${s.team.id}/machines`, { headers: authHeaders() }),
      s.app.request('/api/teams/default/machines', { headers: authHeaders() }),
    ]);
    expect(canonicalMachinesRes.status).toBe(200);
    expect(defaultMachinesRes.status).toBe(200);
    const canonicalMachines = (await canonicalMachinesRes.json()) as Array<{ id: string }>;
    const defaultMachines = (await defaultMachinesRes.json()) as Array<{ id: string }>;
    expect(defaultMachines.map((m) => m.id)).toContain(machineId);
    expect(defaultMachines).toEqual(canonicalMachines);

    const createProviderRes = await s.app.request('/api/teams/default/providers', {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        providerId: 'alias-provider',
        label: 'Alias Provider',
        baseUrl: 'https://api.example.test/v1',
        api: 'openai-completions',
        apiKey: 'sk-test-alias-key-1234',
      }),
    });
    expect(createProviderRes.status).toBe(201);
    const createdProvider = (await createProviderRes.json()) as { id: string; providerId: string };
    expect(createdProvider.providerId).toBe('alias-provider');

    const [canonicalProvidersRes, defaultProvidersRes] = await Promise.all([
      s.app.request(`/api/teams/${s.team.id}/providers`, { headers: authHeaders() }),
      s.app.request('/api/teams/default/providers', { headers: authHeaders() }),
    ]);
    expect(canonicalProvidersRes.status).toBe(200);
    expect(defaultProvidersRes.status).toBe(200);
    expect(await defaultProvidersRes.json()).toEqual(await canonicalProvidersRes.json());

    const putDraftRes = await s.app.request('/api/teams/default/drafts/chief', {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ content: 'draft via alias' }),
    });
    expect(putDraftRes.status).toBe(200);

    const getCanonicalDraftRes = await s.app.request(`/api/teams/${s.team.id}/drafts/chief`, {
      headers: authHeaders(),
    });
    expect(getCanonicalDraftRes.status).toBe(200);
    const draft = (await getCanonicalDraftRes.json()) as { content?: string };
    expect(draft.content).toBe('draft via alias');
  });
});
