import { type MachineStreamEvent, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { markPresence } from '../src/services/machines/machines.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function boot(authToken?: string): TestServer {
  const s = bootServer(authToken ? { authToken } : {});
  servers.push(s);
  return s;
}

const OWNER_TOKEN = 'secret-owner-token';

function ownerPost(s: TestServer, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
}

describe('POST /api/machines/:id/desktop/install & permission-settings', () => {
  test('enforces owner auth, 404/409, and answers 202 after dispatch with installing progress + SSE', async () => {
    const s = boot(OWNER_TOKEN);
    const machineId = insertMachine(s, {
      name: 'tw-dev',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        desktop: {
          ready: false,
          reason: 'not-installed',
          install: { auto: true },
        },
      },
    });

    const unauth = await s.app.request(`/api/machines/${machineId}/desktop/install`, {
      method: 'POST',
    });
    expect([401, 403]).toContain(unauth.status);

    const missing = await ownerPost(s, '/api/machines/missing-id/desktop/install');
    expect(missing.status).toBe(404);

    s.db
      .insert(teamTable)
      .values({
        id: 'other-team',
        name: 'Other',
        createdAt: Date.now(),
        plan: 'free',
        avatarStyle: 'notionist',
      })
      .run();
    s.db
      .insert(machineTable)
      .values({
        id: 'other-machine',
        teamId: 'other-team',
        name: 'other',
        online: true,
        tokenHash: hashCredential('tok-other'),
        capabilities: { mcpServers: [], skills: [] },
      })
      .run();
    const wrongTeam = await ownerPost(s, '/api/machines/other-machine/desktop/install');
    expect(wrongTeam.status).toBe(404);

    const offline = await ownerPost(s, `/api/machines/${machineId}/desktop/install`);
    expect(offline.status).toBe(409);

    const dispatched: MachineStreamEvent[] = [];
    const presence: object[] = [];
    const unsubMachine = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      dispatched.push(event);
    });
    const unsubSse = s.hub.subscribe(s.team.id, {
      send: async (payload: object) => {
        presence.push(payload);
      },
    });
    try {
      const installRes = await ownerPost(s, `/api/machines/${machineId}/desktop/install`);
      expect(installRes.status).toBe(202);
      expect(await installRes.json()).toEqual({ ok: true });
      expect(dispatched.some((event) => event.type === 'machine.desktop.install')).toBe(true);

      const midRow = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
      expect(midRow?.capabilities?.desktop).toEqual({
        ready: false,
        reason: 'installing',
      });
      expect(presence).toContainEqual({
        type: 'machine_presence',
        machineId,
        online: true,
        facets: ['desktop'],
      });

      const permRes = await ownerPost(s, `/api/machines/${machineId}/desktop/permission-settings`, {
        permission: 'screenRecording',
      });
      expect(permRes.status).toBe(202);
      expect(await permRes.json()).toEqual({ ok: true });
      expect(dispatched).toContainEqual({
        type: 'machine.desktop.permission_settings',
        permission: 'screenRecording',
      });

      const permDefault = await ownerPost(
        s,
        `/api/machines/${machineId}/desktop/permission-settings`,
      );
      expect(permDefault.status).toBe(202);
      expect(dispatched).toContainEqual({ type: 'machine.desktop.permission_settings' });

      const invalid = await ownerPost(s, `/api/machines/${machineId}/desktop/permission-settings`, {
        permission: 'microphone',
      });
      expect(invalid.status).toBe(400);
    } finally {
      unsubMachine();
      unsubSse();
    }
  });

  test('accepts legacy protocol presence reason no-vnc-server and stores not-installed', async () => {
    const s = boot();
    const machineToken = 'legacy-runner-token';
    const machineId = insertMachine(s, { name: 'tw-dev-old' });
    s.db
      .update(machineTable)
      .set({ tokenHash: hashCredential(machineToken) })
      .where(eq(machineTable.id, machineId))
      .run();

    const res = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'linux',
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          desktop: { ready: false, reason: 'no-vnc-server' },
        },
      }),
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(updated?.capabilities?.desktop).toEqual({
      ready: false,
      reason: 'not-installed',
    });
  });

  test('a desktop presence change publishes machine_presence so clients refresh', () => {
    const s = boot();
    const machineId = insertMachine(s, {
      name: 'tw-dev',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        desktop: { ready: false, reason: 'not-installed', install: { auto: true } },
      },
    });
    const frames: object[] = [];
    const unsub = s.hub.subscribe(s.team.id, {
      send: async (payload: object) => {
        frames.push(payload);
      },
    });
    try {
      markPresence(
        {
          db: s.db,
          box: s.secretBox,
          hub: s.hub,
          machineHub: s.machineHub,
          user: s.user,
          reposDir: s.reposDir,
          attachmentsDir: s.attachmentsDir,
          skillsDir: s.skillsDir,
        },
        machineId,
        {
          capabilities: {
            mcpServers: [],
            skills: [],
            osPlatform: 'linux',
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            desktop: { ready: true },
          },
        },
      );
      expect(frames).toContainEqual({
        type: 'machine_presence',
        machineId,
        online: true,
        facets: ['desktop'],
      });
      const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
      expect(row?.capabilities?.desktop).toEqual({ ready: true });
    } finally {
      unsub();
    }
  });
});
