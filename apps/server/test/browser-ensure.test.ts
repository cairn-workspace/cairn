import type { MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { computer, machine } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => s?.dispose());

describe('POST /api/teams/:teamId/machines/:machineId/browser/ensure', () => {
  test('returns 404 for unknown machine and 409 for offline machine', async () => {
    s = bootServer();
    const missing = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/machines/missing-machine/browser/ensure`,
      {},
    );
    expect(missing.status).toBe(404);

    const offlineId = insertMachine(s, {
      name: 'offline-mac',
      capabilities: { mcpServers: [], skills: [] },
    });
    s.db.update(machine).set({ online: false }).where(eq(machine.id, offlineId)).run();
    const offline = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/machines/${offlineId}/browser/ensure`,
      {},
    );
    expect(offline.status).toBe(409);
  });

  test('reuses an already-running browser session without dispatching to daemon', async () => {
    s = bootServer();
    const machineId = insertMachine(s, {
      name: 'studio-mac',
      capabilities: { mcpServers: [], skills: [] },
    });
    const existingId = newRecordId();
    const now = nowMs();
    s.db
      .insert(computer)
      .values({
        id: existingId,
        teamId: s.team.id,
        scopeKey: `browser:machine-${machineId}`,
        machineId,
        kind: 'browser',
        providerRef: 'agent-browser',
        state: 'running',
        runningSince: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const sent: MachineStreamEvent[] = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      sent.push(event);
    });

    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/machines/${machineId}/browser/ensure`,
      {},
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      created: boolean;
      computer: { id: string; kind: string; state: string; machine: { id: string } };
    };
    expect(body.created).toBe(false);
    expect(body.computer.id).toBe(existingId);
    expect(body.computer.kind).toBe('browser');
    expect(body.computer.state).toBe('running');
    expect(body.computer.machine.id).toBe(machineId);
    expect(sent).toEqual([]);
  });

  test('launches default browser session on demand and reuses it on subsequent calls', async () => {
    s = bootServer();
    const machineId = insertMachine(s, {
      name: 'linux-box',
      capabilities: { mcpServers: [], skills: [] },
    });
    const rawToken = 'machine-secret-token-ensure';
    s.db
      .update(machine)
      .set({ tokenHash: sha256Hex(rawToken) })
      .where(eq(machine.id, machineId))
      .run();

    const sent: MachineStreamEvent[] = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      sent.push(event);
      if (event.type === 'browser.ensure') {
        const connectionId = s.machineHub.connectionId(machineId);
        void s.app.request(`/api/machine/browser/ensure/${encodeURIComponent(event.requestId)}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${rawToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            connectionId,
            result: { ok: true, session: 'cairn-0123456789' },
          }),
        });
      }
    });

    const first = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/machines/${machineId}/browser/ensure`,
      {},
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      created: boolean;
      computer: { id: string; scopeKey: string; state: string };
    };
    expect(firstBody.created).toBe(true);
    expect(firstBody.computer.state).toBe('running');
    expect(firstBody.computer.scopeKey).toBe(`browser:machine-${machineId}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe('browser.ensure');

    const second = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/machines/${machineId}/browser/ensure`,
      {},
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      created: boolean;
      computer: { id: string };
    };
    expect(secondBody.created).toBe(false);
    expect(secondBody.computer.id).toBe(firstBody.computer.id);
    expect(sent).toHaveLength(1);
  });

  test('returns 502 when daemon fails to start browser session', async () => {
    s = bootServer();
    const machineId = insertMachine(s, {
      name: 'broken-box',
      capabilities: { mcpServers: [], skills: [] },
    });
    const rawToken = 'machine-secret-token-fail';
    s.db
      .update(machine)
      .set({ tokenHash: sha256Hex(rawToken) })
      .where(eq(machine.id, machineId))
      .run();

    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event.type === 'browser.ensure') {
        const connectionId = s.machineHub.connectionId(machineId);
        void s.app.request(`/api/machine/browser/ensure/${encodeURIComponent(event.requestId)}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${rawToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            connectionId,
            result: { ok: false, error: 'chrome launch failed' },
          }),
        });
      }
    });

    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/machines/${machineId}/browser/ensure`,
      {},
    );
    expect(res.status).toBe(502);
  });
});
