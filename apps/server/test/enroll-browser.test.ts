import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

describe('browser authorization flow (W4 #285)', () => {
  test('the start URL uses cairn:// deep link even when CAIRN_WEB_ORIGIN is set', async () => {
    const previous = process.env.CAIRN_WEB_ORIGIN;
    process.env.CAIRN_WEB_ORIGIN = 'https://omarchy.tailnet.example';
    try {
      const s = bootServer();
      const started = await req(s.app, 'POST', '/api/machine/enroll/start', { name: 'probe' });
      const body = (await started.json()) as { enrollId: string; url: string };
      expect(body.url).toBe(
        `cairn://machines/authorize?enroll=${encodeURIComponent(body.enrollId)}`,
      );
      s.dispose();
    } finally {
      if (previous === undefined) delete process.env.CAIRN_WEB_ORIGIN;
      else process.env.CAIRN_WEB_ORIGIN = previous;
    }
  });

  test('start -> poll pending -> confirm -> authorized; unknown/double/invalid gates', async () => {
    const s = bootServer();
    const started = await req(s.app, 'POST', '/api/machine/enroll/start', {
      name: 'mbp-14',
    });
    expect(started.status).toBe(200);
    const startBody = (await started.json()) as {
      enrollId: string;
      url: string;
      code: string;
      pollSecret: string;
    };
    expect(startBody.url).toBe(
      `cairn://machines/authorize?enroll=${encodeURIComponent(startBody.enrollId)}`,
    );

    const pending = await req(s.app, 'POST', '/api/machine/enroll/poll', {
      enrollId: startBody.enrollId,
    });
    expect(await pending.json()).toEqual({
      status: 'pending',
      name: 'mbp-14',
      code: startBody.code,
    });
    for (const [name, shown] of [
      [undefined, false],
      ['', false],
      ['   ', false],
      ['evil\u202emachine', false],
      ['a'.repeat(254), false],
      ['a'.repeat(253), true],
    ] as const) {
      const other = await req(
        s.app,
        'POST',
        '/api/machine/enroll/start',
        name === undefined ? {} : { name },
      );
      const { enrollId, code } = (await other.json()) as { enrollId: string; code: string };
      const polled = await req(s.app, 'POST', '/api/machine/enroll/poll', { enrollId });
      expect(await polled.json()).toEqual(
        shown ? { status: 'pending', name, code } : { status: 'pending', code },
      );
    }
    const unknown = await req(s.app, 'POST', '/api/machine/enroll/poll', {
      enrollId: 'nope',
    });
    expect(await unknown.json()).toEqual({ status: 'expired' });

    const bad = await req(s.app, 'POST', '/api/machine/enroll/confirm', { enrollId: 'nope' });
    expect(bad.status).toBe(404);
    expect(Object.keys((await bad.json()) as object)).toEqual(['error']);

    const confirmed = await req(s.app, 'POST', '/api/machine/enroll/confirm', {
      enrollId: startBody.enrollId,
    });
    expect(confirmed.status).toBe(200);
    const { machine } = (await confirmed.json()) as {
      machine: { machineId: string; token: string; teamId: string; serverUrl: string };
    };
    expect(machine.teamId).toBe(s.team.id);
    expect(machine.serverUrl).toContain('http');
    const row = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, machine.machineId))
      .get();
    expect(row).toMatchObject({
      teamId: s.team.id,
      name: 'mbp-14',
      apiKeyId: null,
      online: false,
    });
    expect(row?.tokenHash).toBeTruthy();

    const after = await req(s.app, 'POST', '/api/machine/enroll/poll', {
      enrollId: startBody.enrollId,
      pollSecret: startBody.pollSecret,
    });
    expect(await after.json()).toEqual({ status: 'authorized', machine });

    const again = await req(s.app, 'POST', '/api/machine/enroll/confirm', {
      enrollId: startBody.enrollId,
    });
    expect(again.status).toBe(409);
  });

  test('enroll poll requires pollSecret for machine credentials, burns token on first delivery, and rate-limits start per IP', async () => {
    const s = bootServer();
    try {
      const started = await req(s.app, 'POST', '/api/machine/enroll/start', {
        name: 'secure-runner',
      });
      expect(started.status).toBe(200);
      const startBody = (await started.json()) as {
        enrollId: string;
        url: string;
        code?: string;
        pollSecret?: string;
      };
      expect(typeof startBody.pollSecret).toBe('string');
      expect(startBody.pollSecret?.length).toBeGreaterThanOrEqual(32);
      expect(startBody.url).not.toContain(startBody.pollSecret ?? '');

      const confirmed = await req(s.app, 'POST', '/api/machine/enroll/confirm', {
        enrollId: startBody.enrollId,
      });
      expect(confirmed.status).toBe(200);
      const { machine } = (await confirmed.json()) as {
        machine: { machineId: string; token: string; teamId: string; serverUrl: string };
      };

      const browserPoll = await req(s.app, 'POST', '/api/machine/enroll/poll', {
        enrollId: startBody.enrollId,
      });
      expect(browserPoll.status).toBe(200);
      expect(await browserPoll.json()).toEqual({
        status: 'authorized',
        name: 'secure-runner',
      });

      const wrongSecret = await req(s.app, 'POST', '/api/machine/enroll/poll', {
        enrollId: startBody.enrollId,
        pollSecret: 'wrong-secret',
      });
      expect(wrongSecret.status).toBe(403);

      const cliPoll = await req(s.app, 'POST', '/api/machine/enroll/poll', {
        enrollId: startBody.enrollId,
        pollSecret: startBody.pollSecret,
      });
      expect(cliPoll.status).toBe(200);
      expect(await cliPoll.json()).toEqual({ status: 'authorized', machine });

      const replay = await req(s.app, 'POST', '/api/machine/enroll/poll', {
        enrollId: startBody.enrollId,
        pollSecret: startBody.pollSecret,
      });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({
        status: 'authorized',
        name: 'secure-runner',
      });

      const peerEnv = { incoming: { socket: { remoteAddress: '203.0.113.10' } } };
      for (let i = 0; i < 20; i += 1) {
        const res = await s.app.request(
          '/api/machine/enroll/start',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: `rate-${i}` }),
          },
          peerEnv,
        );
        expect(res.status, `request ${i}`).toBe(200);
      }
      const throttled = await s.app.request(
        '/api/machine/enroll/start',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'rate-overflow' }),
        },
        peerEnv,
      );
      expect(throttled.status).toBe(429);
    } finally {
      s.dispose();
    }
  });

  test('confirming a remote enrollment from loopback picks the preferred non-loopback route while local enrollments keep caller origin', async () => {
    const s = bootServer({
      remote: {
        listenHost: '0.0.0.0',
        listenPort: 8787,
        networkInterfaces: () => ({
          utun4: [
            {
              address: '100.64.0.10',
              netmask: '255.255.255.255',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: false,
              cidr: '100.64.0.10/32',
            },
          ],
          en0: [
            {
              address: '192.168.1.25',
              netmask: '255.255.255.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: false,
              cidr: '192.168.1.25/24',
            },
          ],
        }),
        tailscaleServeStatus: async () => null,
      },
    });
    const remotePeer = { incoming: { socket: { remoteAddress: '203.0.113.5' } } };
    try {
      const remoteByCodeStart = await s.app.request(
        'http://127.0.0.1:8787/api/machine/enroll/start',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'remote-by-code' }),
        },
        remotePeer,
      );
      expect(remoteByCodeStart.status).toBe(200);
      const remoteByCode = (await remoteByCodeStart.json()) as { code: string };
      const confirmByCode = await s.app.request(
        'http://127.0.0.1:8787/api/machine/enroll/confirm',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: remoteByCode.code }),
        },
      );
      expect(confirmByCode.status).toBe(200);
      const byCodeBody = (await confirmByCode.json()) as {
        machine: { serverUrl: string; fallbackServerUrls?: string[] };
      };
      expect(byCodeBody.machine.serverUrl).toBe('http://100.64.0.10:8787');
      expect(byCodeBody.machine.fallbackServerUrls).toEqual(['http://192.168.1.25:8787']);

      const remoteByIdStart = await s.app.request(
        'http://127.0.0.1:8787/api/machine/enroll/start',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'remote-by-id' }),
        },
        remotePeer,
      );
      expect(remoteByIdStart.status).toBe(200);
      const remoteById = (await remoteByIdStart.json()) as { enrollId: string };
      const confirmById = await s.app.request('http://127.0.0.1:8787/api/machine/enroll/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enrollId: remoteById.enrollId }),
      });
      expect(confirmById.status).toBe(200);
      const byIdBody = (await confirmById.json()) as { machine: { serverUrl: string } };
      expect(byIdBody.machine.serverUrl).toBe('http://100.64.0.10:8787');

      const localPeer = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
      const localStart = await s.app.request(
        'http://127.0.0.1:8787/api/machine/enroll/start',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'local-runner' }),
        },
        localPeer,
      );
      expect(localStart.status).toBe(200);
      const local = (await localStart.json()) as { enrollId: string };
      const localConfirm = await s.app.request('http://127.0.0.1:8787/api/machine/enroll/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enrollId: local.enrollId }),
      });
      expect(localConfirm.status).toBe(200);
      const localBody = (await localConfirm.json()) as { machine: { serverUrl: string } };
      expect(localBody.machine.serverUrl).toBe('http://127.0.0.1:8787');
    } finally {
      s.dispose();
    }
  });
});
