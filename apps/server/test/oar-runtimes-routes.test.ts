import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import type { AppContext } from '../src/context.js';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import type { AgySessionlessInspector } from '../src/routes/oar-runtimes.js';
import { createPairedDevice } from '../src/services/machines/paired-devices.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-runtimes';
const EMAIL = 'operator@example.com';
const OAUTH_TOKEN = `ya29.${'a'.repeat(32)}`;
const AUTH_PATH = '/home/operator/.gemini/antigravity-cli/antigravity-oauth-token';

function ownerHeaders(): Record<string, string> {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function setInspector(s: TestServer, inspector: AgySessionlessInspector): void {
  (s.ctx as AppContext).agySessionless = inspector;
}

function availableInspector(): AgySessionlessInspector {
  return {
    async installation() {
      return {
        kind: 'ok',
        value: { kind: 'available', via: 'executable', version: '1.5.25' },
      };
    },
    async installedSessionCapabilities() {
      return { kind: 'ok', value: { steer: true, taskEventTypes: [] } };
    },
    async listModels() {
      return {
        kind: 'ok',
        value: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', default: true }],
      };
    },
    async authStatus() {
      return {
        kind: 'ok',
        value: {
          kind: 'logged_in',
          source: AUTH_PATH,
          account: { email: EMAIL, plan: 'Google AI Pro', method: 'oauth' },
        },
      };
    },
    async accountUsage() {
      return {
        kind: 'ok',
        value: {
          kind: 'available',
          email: EMAIL,
          rateLimited: false,
          windows: [{ label: 'Gemini Models', usedRatio: 0.25 }],
        },
      };
    },
    async checkUpdate() {
      return {
        kind: 'ok',
        value: {
          kind: 'ok',
          installed: '1.5.25',
          latest: '1.5.25',
          updateAvailable: false,
          source: `agy update --check (${OAUTH_TOKEN})`,
        },
      };
    },
  };
}

function request(s: TestServer, headers: Record<string, string>): Promise<Response> {
  return Promise.resolve(s.app.request('/api/oar/runtimes/antigravity', { headers }));
}

function machineHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function pushInventory(s: TestServer, token: string, body: unknown): Promise<Response> {
  return Promise.resolve(
    s.app.request('/api/machine/oar/runtimes/antigravity', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify(body),
    }),
  );
}

function expectAllUnsupported(body: Record<string, unknown>): void {
  for (const facet of ['installation', 'capabilities', 'models', 'auth', 'quota', 'update']) {
    expect(body[facet]).toMatchObject({ kind: 'unsupported' });
  }
}

const REPORTED_INVENTORY = {
  installation: {
    kind: 'ok',
    value: { kind: 'available', via: 'executable', version: '1.5.25' },
  },
  capabilities: { kind: 'ok', value: { steer: true, taskEventTypes: [] } },
  models: {
    kind: 'ok',
    value: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', default: true }],
  },
  auth: {
    kind: 'ok',
    value: {
      kind: 'logged_in',
      source: AUTH_PATH,
      account: { email: EMAIL, plan: 'Google AI Pro', method: 'oauth' },
    },
  },
  quota: {
    kind: 'ok',
    value: {
      kind: 'available',
      email: EMAIL,
      rateLimited: false,
      windows: [{ label: 'Gemini Models', usedRatio: 0.25 }],
    },
  },
  update: {
    kind: 'ok',
    value: {
      kind: 'ok',
      installed: '1.5.25',
      latest: '1.5.25',
      updateAvailable: false,
      source: `agy update --check (${OAUTH_TOKEN})`,
    },
  },
};

test('owner reads the redacted AGY sessionless inventory without leaking email, token, or path', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  setInspector(s, availableInspector());

  const response = await request(s, ownerHeaders());

  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    installation: { kind: 'ok', value: { kind: 'available', version: '1.5.25' } },
    capabilities: { kind: 'ok', value: { steer: true } },
    models: { kind: 'ok', value: [{ id: 'gemini-3-pro' }] },
    auth: { kind: 'ok', value: { kind: 'logged_in' } },
    quota: { kind: 'ok', value: { kind: 'available' } },
    update: { kind: 'ok', value: { kind: 'ok' } },
  });

  const text = JSON.stringify(body);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(OAUTH_TOKEN);
  expect(text).not.toContain('ya29.');
  expect(text).not.toContain(AUTH_PATH);
  expect(JSON.stringify(body.auth)).toContain('[REDACTED_EMAIL]');
  expect(JSON.stringify(body.quota)).toContain('[REDACTED_EMAIL]');
});

test('a paired device receives the same runtime inventory as any signed-in member', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  let installationCalls = 0;
  setInspector(s, {
    ...availableInspector(),
    async installation() {
      installationCalls += 1;
      return { kind: 'ok', value: { kind: 'available', version: '1.5.25' } };
    },
  });
  const { token } = createPairedDevice(s.db, { teamId: s.team.id, name: 'Phone' });

  const response = await request(s, { authorization: `Bearer ${token}` });

  expect(response.status).toBe(200);
  expect(installationCalls).toBe(1);
});

test('with no inspector every facet is unsupported instead of fabricating auth or quota', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });

  const response = await request(s, ownerHeaders());

  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  expect(body).toEqual({
    installation: {
      kind: 'unsupported',
      operation: 'installation',
      code: 'capability_unavailable',
      reason: expect.any(String),
    },
    capabilities: {
      kind: 'unsupported',
      operation: 'installedSessionCapabilities',
      code: 'capability_unavailable',
      reason: expect.any(String),
    },
    models: {
      kind: 'unsupported',
      operation: 'listModels',
      code: 'capability_unavailable',
      reason: expect.any(String),
    },
    auth: {
      kind: 'unsupported',
      operation: 'authStatus',
      code: 'capability_unavailable',
      reason: expect.any(String),
    },
    quota: {
      kind: 'unsupported',
      operation: 'accountUsage',
      code: 'capability_unavailable',
      reason: expect.any(String),
    },
    update: {
      kind: 'unsupported',
      operation: 'checkUpdate',
      code: 'capability_unavailable',
      reason: expect.any(String),
    },
  });
});

test('an inspector failure is reported as unavailable and redacts its message', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  setInspector(s, {
    ...availableInspector(),
    async installation() {
      throw new Error(`probe failed for ${EMAIL} with ${OAUTH_TOKEN}`);
    },
  });

  const response = await request(s, ownerHeaders());

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    installation: Record<string, unknown>;
  };
  expect(body.installation).toMatchObject({
    kind: 'unavailable',
    operation: 'installation',
    code: 'operation_failed',
  });
  const text = JSON.stringify(body);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(OAUTH_TOKEN);
  expect(text).toContain('[REDACTED_EMAIL]');
});

test('a machine-reported snapshot is redacted, stored, and returned to the owner', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  const machineId = insertMachine(s, { name: 'agy-host' });
  const token = machineToken(s, machineId);

  const accepted = await pushInventory(s, token, REPORTED_INVENTORY);

  expect(accepted.status).toBe(200);
  expect(accepted.headers.get('cache-control')).toBe('no-store');
  expect(await accepted.json()).toEqual({ ok: true });

  const response = await request(s, ownerHeaders());

  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    installation: { kind: 'ok', value: { kind: 'available', version: '1.5.25' } },
    capabilities: { kind: 'ok', value: { steer: true } },
    models: { kind: 'ok', value: [{ id: 'gemini-3-pro' }] },
    auth: { kind: 'ok', value: { kind: 'logged_in' } },
    quota: { kind: 'ok', value: { kind: 'available' } },
    update: { kind: 'ok', value: { kind: 'ok' } },
  });
  const text = JSON.stringify(body);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(OAUTH_TOKEN);
  expect(text).not.toContain('ya29.');
  expect(text).not.toContain(AUTH_PATH);
  expect(JSON.stringify(body.auth)).toContain('[REDACTED_EMAIL]');
  expect(JSON.stringify(body.quota)).toContain('[REDACTED_EMAIL]');
});

test('reporting without a valid machine token is rejected before anything is stored', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });

  const missing = await s.app.request('/api/machine/oar/runtimes/antigravity', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(REPORTED_INVENTORY),
  });
  expect(missing.status).toBe(401);

  const bogus = await pushInventory(s, 'not-a-machine-token', REPORTED_INVENTORY);
  expect(bogus.status).toBe(401);

  const owner = await request(s, ownerHeaders());
  expectAllUnsupported((await owner.json()) as Record<string, unknown>);
});

test('a malformed snapshot is rejected instead of replacing the honest fallback', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  const machineId = insertMachine(s, { name: 'agy-host' });
  const token = machineToken(s, machineId);

  const rejected = await pushInventory(s, token, {
    installation: { kind: 'ok' },
    capabilities: { kind: 'ok', value: {} },
    models: { kind: 'ok', value: [] },
    auth: { kind: 'ok', value: {} },
    quota: { kind: 'ok', value: {} },
    update: { kind: 'ok', value: {} },
  });

  expect(rejected.status).toBe(400);

  const owner = await request(s, ownerHeaders());
  expect(owner.status).toBe(200);
  expectAllUnsupported((await owner.json()) as Record<string, unknown>);
});

test('an explicitly injected inspector wins over the stored daemon report', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  const machineId = insertMachine(s, { name: 'agy-host' });
  const token = machineToken(s, machineId);
  await pushInventory(s, token, {
    ...REPORTED_INVENTORY,
    installation: {
      kind: 'ok',
      value: { kind: 'available', via: 'executable', version: '0.0.1' },
    },
  });

  setInspector(s, availableInspector());
  const response = await request(s, ownerHeaders());
  const body = (await response.json()) as Record<string, unknown>;

  expect(body.installation).toMatchObject({
    kind: 'ok',
    value: { kind: 'available', version: '1.5.25' },
  });
});

test('a report from another team is not served to this owner', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  const otherTeamId = 'team-other-oar-runtimes';
  s.db
    .insert(teamTable)
    .values({ id: otherTeamId, name: 'Other team', createdAt: Date.now() })
    .run();
  const otherMachineId = insertMachine(s, { name: 'other-host' });
  s.db
    .update(machineTable)
    .set({ teamId: otherTeamId })
    .where(eq(machineTable.id, otherMachineId))
    .run();
  const token = machineToken(s, otherMachineId);

  const accepted = await pushInventory(s, token, REPORTED_INVENTORY);
  expect(accepted.status).toBe(200);

  const response = await request(s, ownerHeaders());
  expectAllUnsupported((await response.json()) as Record<string, unknown>);
});
