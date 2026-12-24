import { createHash } from 'node:crypto';
import { type MachineStreamEvent, machineEnrollResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import pino from 'pino';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  machine as machineTable,
  provider as providerTable,
  routingRule as routingRuleTable,
  team as teamTable,
} from '../src/db/schema.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import {
  bootServer,
  createTestApiKey,
  seedRoute,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

function issueKey(s: TestServer, name: string): string {
  return createTestApiKey(s, {
    teamId: s.team.id,
    name,
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
}

function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown; peer?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(
      path,
      {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      },
      opts.peer === undefined ? undefined : { incoming: { socket: { remoteAddress: opts.peer } } },
    ),
  );
}

async function enroll(
  s: TestServer,
  apiKey: string,
  name: string,
): Promise<{ machineId: string; token: string }> {
  const res = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: apiKey,
    body: readyMachine({ teamId: s.team.id, name, cliVersion: '0.1.0' }),
  });
  expect(res.status).toBe(200);
  return machineEnrollResponseSchema.parse(await res.json());
}

async function openMachineStream(app: Hono, token: string) {
  const ctrl = new AbortController();
  const res = await app.request('/api/machine/stream', {
    headers: { authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  const events: MachineStreamEvent[] = [];
  let ended = false;
  let connectionId: string | null = null;
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    if (!reader) return;
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const ev = JSON.parse(line.slice(5).trim()) as MachineStreamEvent;
            if (ev.type === 'hello') connectionId = ev.connectionId;
            else events.push(ev);
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {
      void 0;
    }
    ended = true;
  })();
  return {
    status: res.status,
    events,
    connectionId: () => connectionId,
    async waitEnded(timeoutMs = 3000): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (!ended && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      return ended;
    },
    abort(): void {
      ctrl.abort();
      void pump;
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

function tokenHashOf(s: TestServer, machineId: string): string | null | undefined {
  return s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()?.tokenHash;
}

async function setupWorld(
  opts: {
    pingIntervalMs?: number;
    authToken?: string;
    logger?: pino.Logger;
    pinRoute?: boolean;
  } = {},
) {
  const s = bootServer({
    claimHoldMs: 200,
    pingIntervalMs: opts.pingIntervalMs ?? 3_600_000,
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
    ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
  });
  const apiKey = issueKey(s, 'key-a');
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-1',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const a = await enroll(s, apiKey, 'host-a');
  seedTaskModel(s, { provider: 'stub-gw', modelId: 'stub-model' });
  seedRoute(s, 'coordinator', {
    provider: 'stub-gw',
    modelId: 'stub-model',
    machineId: opts.pinRoute !== false ? a.machineId : null,
  });
  return { s, apiKey, a };
}

describe('machine token revocation (#2494)', () => {
  test('revoke closes a live machine stream after sending shutdown, keeps the row, nulls the token', async () => {
    const w = await setupWorld();
    try {
      const stream = await openMachineStream(w.s.app, w.a.token);
      expect(stream.status).toBe(200);
      await call(w.s.app, 'POST', '/api/machine/presence', { cred: w.a.token, body: {} });
      await waitFor(() => w.s.machineHub.streamCount(w.s.team.id) === 1);

      const res = await call(w.s.app, 'POST', `/api/machines/${w.a.machineId}/revoke`);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');

      expect(await stream.waitEnded()).toBe(true);
      expect(stream.events.at(0)).toEqual({ type: 'shutdown' });
      expect(w.s.machineHub.streamCount(w.s.team.id)).toBe(0);

      const row = w.s.db
        .select()
        .from(machineTable)
        .where(eq(machineTable.id, w.a.machineId))
        .get();
      expect(row).toBeDefined();
      expect(row?.tokenHash).toBeNull();
      expect(row?.online).toBe(false);
      expect(row?.apiKeyId).not.toBeNull();
      const pinned = w.s.db
        .select()
        .from(routingRuleTable)
        .where(eq(routingRuleTable.use, 'coordinator'))
        .get();
      expect(pinned?.machineId).toBe(w.a.machineId);
    } finally {
      w.s.dispose();
    }
  });

  test('after revoke the old token is refused on every machine endpoint and on stream reconnect', async () => {
    const w = await setupWorld();
    try {
      const revoke = await call(w.s.app, 'POST', `/api/machines/${w.a.machineId}/revoke`);
      expect(revoke.status).toBe(204);
      const probes: [string, string][] = [
        ['GET', '/api/machine/me'],
        ['GET', '/api/machine/stream'],
        ['POST', '/api/machine/presence'],
        ['POST', '/api/machine/offline'],
      ];
      for (const [method, path] of probes) {
        const res = await call(
          w.s.app,
          method,
          path,
          method === 'POST' ? { cred: w.a.token, body: {} } : { cred: w.a.token },
        );
        expect(res.status, `${method} ${path}`).toBe(401);
      }
    } finally {
      w.s.dispose();
    }
  });

  test('revoke is idempotent and an unknown machine id is 404', async () => {
    const w = await setupWorld();
    try {
      const first = await call(w.s.app, 'POST', `/api/machines/${w.a.machineId}/revoke`);
      const second = await call(w.s.app, 'POST', `/api/machines/${w.a.machineId}/revoke`);
      expect(first.status).toBe(204);
      expect(second.status).toBe(204);
      expect(tokenHashOf(w.s, w.a.machineId)).toBeNull();
      const ghost = await call(w.s.app, 'POST', '/api/machines/machine-ghost/revoke');
      expect(ghost.status).toBe(404);
    } finally {
      w.s.dispose();
    }
  });

  test('PATCH /api/machines/:id returns 404 for a revoked machine without mutating it', async () => {
    const w = await setupWorld();
    try {
      const revoke = await call(w.s.app, 'POST', `/api/machines/${w.a.machineId}/revoke`);
      expect(revoke.status).toBe(204);
      const patch = await call(w.s.app, 'PATCH', `/api/machines/${w.a.machineId}`, {
        body: { name: 'renamed-after-revoke' },
      });
      expect(patch.status).toBe(404);
      const row = w.s.db
        .select({ name: machineTable.name })
        .from(machineTable)
        .where(eq(machineTable.id, w.a.machineId))
        .get();
      expect(row?.name).toBe('host-a');
    } finally {
      w.s.dispose();
    }
  });

  test('a machine of another team is 404 and keeps its token', async () => {
    const w = await setupWorld();
    try {
      w.s.db
        .insert(teamTable)
        .values({
          id: 'team-other',
          name: 'Other',
          createdAt: 1,
          plan: 'free',
          avatarStyle: 'notionist',
        })
        .run();
      w.s.db
        .insert(machineTable)
        .values(
          readyMachine({
            id: 'machine-foreign',
            teamId: 'team-other',
            name: 'foreign',
            online: true,
            tokenHash: createHash('sha256').update('foreign-token').digest('hex'),
          }),
        )
        .run();
      const res = await call(w.s.app, 'POST', '/api/machines/machine-foreign/revoke');
      expect(res.status).toBe(404);
      expect(tokenHashOf(w.s, 'machine-foreign')).not.toBeNull();
    } finally {
      w.s.dispose();
    }
  });

  test('DELETE closes the live stream of the deleted machine', async () => {
    const w = await setupWorld({ pinRoute: false });
    try {
      const stream = await openMachineStream(w.s.app, w.a.token);
      await waitFor(() => w.s.machineHub.streamCount(w.s.team.id) === 1);
      const res = await call(w.s.app, 'DELETE', `/api/machines/${w.a.machineId}`);
      expect(res.status).toBe(204);
      expect(await stream.waitEnded()).toBe(true);
      expect(stream.events.at(0)).toEqual({ type: 'shutdown' });
      expect(w.s.machineHub.streamCount(w.s.team.id)).toBe(0);
    } finally {
      w.s.dispose();
    }
  });

  test('ping-time revalidation closes a stream whose tokenHash was changed directly in the database', async () => {
    const w = await setupWorld({ pingIntervalMs: 30 });
    try {
      const stream = await openMachineStream(w.s.app, w.a.token);
      await waitFor(() => w.s.machineHub.streamCount(w.s.team.id) === 1);
      w.s.db
        .update(machineTable)
        .set({ tokenHash: createHash('sha256').update('rotated-elsewhere').digest('hex') })
        .where(eq(machineTable.id, w.a.machineId))
        .run();
      expect(await stream.waitEnded()).toBe(true);
      expect(w.s.machineHub.streamCount(w.s.team.id)).toBe(0);
    } finally {
      w.s.dispose();
    }
  });

  test('ping-time revalidation closes a stream whose machine row was deleted directly', async () => {
    const w = await setupWorld({ pingIntervalMs: 30, pinRoute: false });
    try {
      const stream = await openMachineStream(w.s.app, w.a.token);
      await waitFor(() => w.s.machineHub.streamCount(w.s.team.id) === 1);
      w.s.db.delete(machineTable).where(eq(machineTable.id, w.a.machineId)).run();
      expect(await stream.waitEnded()).toBe(true);
    } finally {
      w.s.dispose();
    }
  });

  test('a healthy stream survives ping revalidation', async () => {
    const w = await setupWorld({ pingIntervalMs: 30 });
    try {
      const stream = await openMachineStream(w.s.app, w.a.token);
      await waitFor(() => w.s.machineHub.streamCount(w.s.team.id) === 1);
      await new Promise((r) => setTimeout(r, 200));
      expect(await stream.waitEnded(50)).toBe(false);
      stream.abort();
    } finally {
      w.s.dispose();
    }
  });

  test('neither the token nor its hash appears in the revoke response, the machine list or the logs', async () => {
    const logs: string[] = [];
    const w = await setupWorld({
      logger: pino({ level: 'trace' }, { write: (line) => logs.push(line) }),
    });
    try {
      const hashBefore = tokenHashOf(w.s, w.a.machineId);
      expect(hashBefore).toBeTruthy();
      const revoke = await call(w.s.app, 'POST', `/api/machines/${w.a.machineId}/revoke`);
      const list = await call(w.s.app, 'GET', `/api/teams/${w.s.team.id}/machines`);
      const surfaces = [await revoke.text(), await list.text(), logs.join('\n')].join('\n');
      expect(surfaces).not.toContain(w.a.token);
      expect(surfaces).not.toContain(hashBefore ?? 'unreachable');
      expect(surfaces).not.toContain('tokenHash');
    } finally {
      w.s.dispose();
    }
  });
});

describe('MachineWakeHub.revokeMachine', () => {
  test.each(['team-1', 'team-2'])(
    'replacement on %s closes the previous stream and revocation leaves no orphan broadcast subscriber',
    (nextTeam) => {
      const hub = new MachineWakeHub();
      const oldEvents: MachineStreamEvent[] = [];
      const newEvents: MachineStreamEvent[] = [];
      let oldClosed = 0;
      let newClosed = 0;
      const releaseOld = hub.subscribeMachine(
        'team-1',
        'm-1',
        (event) => oldEvents.push(event),
        () => {
          oldClosed += 1;
        },
      );
      const releaseNew = hub.subscribeMachine(
        nextTeam,
        'm-1',
        (event) => newEvents.push(event),
        () => {
          newClosed += 1;
        },
      );
      hub.revokeMachine('m-1');
      hub.wake('team-1');
      hub.wake('team-2');
      expect(oldEvents).toEqual([{ type: 'shutdown' }]);
      expect(newEvents).toEqual([{ type: 'shutdown' }]);
      expect([oldClosed, newClosed]).toEqual([1, 1]);
      expect(hub.streamCount('team-1') + hub.streamCount('team-2')).toBe(0);
      releaseOld();
      releaseNew();
      expect(hub.isConnected('m-1')).toBe(false);
    },
  );

  test('sends shutdown, calls close, removes the machine from team and machine maps', () => {
    const hub = new MachineWakeHub();
    const sent: MachineStreamEvent[] = [];
    let closed = 0;
    hub.subscribeMachine(
      'team-1',
      'm-1',
      (ev) => sent.push(ev),
      () => {
        closed += 1;
      },
    );
    expect(hub.streamCount('team-1')).toBe(1);
    hub.revokeMachine('m-1');
    expect(sent).toEqual([{ type: 'shutdown' }]);
    expect(closed).toBe(1);
    expect(hub.streamCount('team-1')).toBe(0);
    hub.wake('team-1');
    expect(sent).toEqual([{ type: 'shutdown' }]);
  });

  test('unknown machine is a no-op and a second revoke does not close twice', () => {
    const hub = new MachineWakeHub();
    expect(() => hub.revokeMachine('nobody')).not.toThrow();
    let closed = 0;
    hub.subscribeMachine(
      'team-1',
      'm-1',
      () => {},
      () => {
        closed += 1;
      },
    );
    hub.revokeMachine('m-1');
    hub.revokeMachine('m-1');
    expect(closed).toBe(1);
  });

  test('a throwing send does not stop the close', () => {
    const hub = new MachineWakeHub();
    let closed = 0;
    hub.subscribeMachine(
      'team-1',
      'm-1',
      () => {
        throw new Error('socket gone');
      },
      () => {
        closed += 1;
      },
    );
    hub.revokeMachine('m-1');
    expect(closed).toBe(1);
  });
});
