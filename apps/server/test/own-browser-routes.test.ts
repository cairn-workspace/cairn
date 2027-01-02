import { type MachineStreamEvent, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

const OWNER_TOKEN = 'secret-owner-token';

function ownerReq(s: TestServer, method: string, path: string): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    }),
  );
}

describe('POST /api/machines/:id/own-browser/check & bootstrap ownBrowserStatus', () => {
  test('dispatches machine.own_browser.check when connected, returns 409 offline, and exposes ownBrowserStatus in bootstrap', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    servers.push(s);
    const machineId = insertMachine(s, {
      name: 'mac-mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        ownBrowserStatus: { state: 'pairing', pairingCode: '123 456', checkedAt: 1700000000000 },
      },
    });

    const unauth = await s.app.request(`/api/machines/${machineId}/own-browser/check`, {
      method: 'POST',
    });
    expect([401, 403]).toContain(unauth.status);

    const offline = await ownerReq(s, 'POST', `/api/machines/${machineId}/own-browser/check`);
    expect(offline.status).toBe(409);

    const frames: MachineStreamEvent[] = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      frames.push(ev);
    });
    try {
      const ok = await ownerReq(s, 'POST', `/api/machines/${machineId}/own-browser/check`);
      expect(ok.status).toBe(202);
      expect(await ok.json()).toEqual({ ok: true });
      expect(frames.some((f) => f.type === 'machine.own_browser.check')).toBe(true);
    } finally {
      unsub();
    }

    const bootRes = await ownerReq(s, 'GET', '/api/bootstrap');
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      machines: Array<{
        id: string;
        capabilities?: { ownBrowserStatus?: { state: string; pairingCode?: string } };
      }>;
    };
    const m = bootJson.machines.find((item) => item.id === machineId);
    expect(m?.capabilities?.ownBrowserStatus).toEqual({
      state: 'pairing',
      pairingCode: '123 456',
      checkedAt: 1700000000000,
    });
  });
});
