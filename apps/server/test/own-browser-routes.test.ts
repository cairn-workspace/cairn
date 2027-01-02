import { type MachineStreamEvent, RUNNER_PROTOCOL_VERSION, SSE_EVENT_TYPES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { markPresence } from '../src/machines/machine-presence.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function machineDepsOf(s: TestServer) {
  return {
    db: s.db,
    box: s.secretBox,
    hub: s.hub,
    machineHub: s.machineHub,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
}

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

function ownerPost(s: TestServer, path: string): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    }),
  );
}

describe('own-browser routes & presence', () => {
  test('POST /api/machines/:id/own-browser/check enforces auth, team isolation, offline 409, and online 202 dispatch', async () => {
    const s = boot(OWNER_TOKEN);
    const machineId = insertMachine(s, {
      name: 'mac-pro',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      },
    });

    const unauth = await s.app.request(`/api/machines/${machineId}/own-browser/check`, {
      method: 'POST',
    });
    expect([401, 403]).toContain(unauth.status);

    expect((await ownerPost(s, '/api/machines/missing/own-browser/check')).status).toBe(404);

    s.db.insert(teamTable).values({ id: 'other-team', name: 'Other', createdAt: Date.now() }).run();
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
    expect((await ownerPost(s, '/api/machines/other-machine/own-browser/check')).status).toBe(404);

    expect((await ownerPost(s, `/api/machines/${machineId}/own-browser/check`)).status).toBe(409);

    const frames: MachineStreamEvent[] = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      frames.push(ev);
    });
    try {
      const res = await ownerPost(s, `/api/machines/${machineId}/own-browser/check`);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true });
      expect(frames.some((f) => f.type === 'machine.own_browser.check')).toBe(true);
    } finally {
      unsub();
    }
  });

  test('markPresence publishes tools facet when ownBrowserStatus changes and bootstrap exposes it', async () => {
    const s = boot(OWNER_TOKEN);
    const machineId = insertMachine(s, {
      name: 'mac-pro',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      },
    });
    const events: Array<{ type: string; facets?: string[] }> = [];
    const sub = {
      send: async (payload: object) => {
        events.push(payload as { type: string; facets?: string[] });
      },
    };
    const unsub = s.hub.subscribe(s.team.id, sub);
    try {
      markPresence(
        machineDepsOf(s),
        machineId,
        {
          capabilities: {
            mcpServers: [],
            skills: [],
            osPlatform: 'darwin',
            ownBrowser: true,
            ownBrowserStatus: {
              state: 'connected',
              layer: 'authoritative',
              daemonRunning: true,
              daemonVersion: '2.5.0',
              browserCount: 1,
              tabCount: 23,
              browserLabel: 'Chrome',
              checkedAt: 1_700_000_000_000,
            },
          },
        },
        true,
      );
      expect(
        events.some(
          (ev) => ev.type === SSE_EVENT_TYPES.machinePresence && ev.facets?.includes('tools'),
        ),
      ).toBe(true);

      const res = await s.app.request('/api/bootstrap', {
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      });
      expect(res.status).toBe(200);
      const bootData = (await res.json()) as {
        machines: Array<{ id: string; capabilities?: Record<string, unknown> }>;
      };
      const reported = bootData.machines.find((m) => m.id === machineId)?.capabilities;
      expect(reported?.ownBrowser).toBe(true);
      expect(reported?.ownBrowserStatus).toEqual({
        state: 'connected',
        layer: 'authoritative',
        daemonRunning: true,
        daemonVersion: '2.5.0',
        browserCount: 1,
        tabCount: 23,
        browserLabel: 'Chrome',
        checkedAt: 1_700_000_000_000,
      });
    } finally {
      unsub();
    }
  });
});
