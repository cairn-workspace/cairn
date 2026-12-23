import { type MachineStreamEvent, parseReportedCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { machine } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function createConnectedTestServer() {
  const s = bootServer();
  servers.push(s);
  const machineId = insertMachine(s, { name: 'studio-mini' });
  const machineToken = 'cleanup-test-token';
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(machineToken), online: true })
    .where(eq(machine.id, machineId))
    .run();
  const events: MachineStreamEvent[] = [];
  let handler: ((event: MachineStreamEvent) => void) | undefined;
  const unsub = s.ctx.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
    events.push(ev);
    handler?.(ev);
  });
  const connectionId = s.ctx.machineHub.connectionId(machineId) ?? '';
  return {
    s,
    teamId: s.team.id,
    machineId,
    machineToken,
    connectionId,
    events,
    onEvent(fn: (event: MachineStreamEvent) => void) {
      handler = fn;
    },
    disconnect: unsub,
  };
}

describe('machine disk cleanup API', () => {
  it('preserves capabilities.cleanup in parseReportedCapabilities', () => {
    const parsed = parseReportedCapabilities({
      mcpServers: [],
      skills: [],
      cleanup: [
        { id: 'worktrees', sizeMb: 512 },
        { id: 'caches', sizeMb: 1024 },
        { id: 'logs', sizeMb: 64 },
      ],
    });
    expect(parsed?.cleanup).toEqual([
      { id: 'worktrees', sizeMb: 512 },
      { id: 'caches', sizeMb: 1024 },
      { id: 'logs', sizeMb: 64 },
    ]);
  });

  it('dispatches machine.disk.cleanup and returns measured freedMb', async () => {
    const env = createConnectedTestServer();
    env.onEvent((event) => {
      if (event.type !== 'machine.disk.cleanup') return;
      void env.s.app.request(`/api/machine/disk-cleanup/${event.requestId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          connectionId: env.connectionId,
          result: { status: 'cleaned', freedMb: 1536 },
        }),
      });
    });

    const res = await req(
      env.s.app,
      'POST',
      `/api/teams/${env.teamId}/machines/${env.machineId}/cleanup`,
      { groups: ['worktrees', 'logs'] },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ freedMb: 1536 });
    expect(env.events.some((e) => e.type === 'machine.disk.cleanup')).toBe(true);
  });

  it('returns 400 when groups is empty, 409 when offline, and 500 on runner failure', async () => {
    const env = createConnectedTestServer();
    const badRes = await req(
      env.s.app,
      'POST',
      `/api/teams/${env.teamId}/machines/${env.machineId}/cleanup`,
      { groups: [] },
    );
    expect(badRes.status).toBe(400);

    env.onEvent((event) => {
      if (event.type !== 'machine.disk.cleanup') return;
      void env.s.app.request(`/api/machine/disk-cleanup/${event.requestId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          connectionId: env.connectionId,
          result: { status: 'failed', error: 'directory busy' },
        }),
      });
    });
    const failRes = await req(
      env.s.app,
      'POST',
      `/api/teams/${env.teamId}/machines/${env.machineId}/cleanup`,
      { groups: ['logs'] },
    );
    expect(failRes.status).toBe(500);

    env.disconnect();
    const offlineRes = await req(
      env.s.app,
      'POST',
      `/api/teams/${env.teamId}/machines/${env.machineId}/cleanup`,
      { groups: ['caches'] },
    );
    expect(offlineRes.status).toBe(409);
  });
});
