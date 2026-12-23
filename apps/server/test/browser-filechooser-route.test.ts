import { chiefIdFormat, type MachineStreamEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { computer } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => s?.dispose());

function setupBrowserMachine() {
  s = bootServer();
  const machineId = insertMachine(s, {
    name: 'mbp-browser',
    capabilities: { mcpServers: [], skills: [] },
  });
  const chiefId = chiefIdFormat(s.user.id, s.team.id);
  const computerId = newRecordId();
  const now = nowMs();
  const scopeKey = `browser:${chiefId}`;
  s.db
    .insert(computer)
    .values({
      id: computerId,
      teamId: s.team.id,
      scopeKey,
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
  const detach = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    sent.push(event);
  });
  return { machineId, computerId, scopeKey, sent, detach };
}

describe('POST /api/teams/:teamId/computers/:computerId/filechooser', () => {
  test('requires an active user control lease and relays uploaded files to the browser host', async () => {
    const { computerId, scopeKey, sent } = setupBrowserMachine();
    const path = `/api/teams/${s.team.id}/computers/${computerId}/filechooser`;

    const withoutLease = await req(s.app, 'POST', path, {
      leaseId: 'missing-lease',
      requestId: 'fc-1',
      files: [{ name: 'pic.png', contentBase64: Buffer.from('png-bytes').toString('base64') }],
    });
    expect(withoutLease.status).toBe(409);
    expect(sent).toEqual([]);

    const leaseRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/computers/${computerId}/control`,
      {},
    );
    expect(leaseRes.status).toBe(201);
    const { leaseId } = (await leaseRes.json()) as { leaseId: string };

    const emptyFiles = await req(s.app, 'POST', path, {
      leaseId,
      requestId: 'fc-1',
      files: [],
    });
    expect(emptyFiles.status).toBe(400);

    const okRes = await req(s.app, 'POST', path, {
      leaseId,
      requestId: 'fc-1',
      files: [
        {
          name: 'invoice.pdf',
          mimeType: 'application/pdf',
          contentBase64: Buffer.from('%PDF-1.4').toString('base64'),
        },
      ],
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
    expect(sent).toEqual([
      {
        type: 'browser.filechooser.respond',
        requestId: 'fc-1',
        scopeKey,
        canceled: false,
        files: [
          {
            name: 'invoice.pdf',
            mimeType: 'application/pdf',
            contentBase64: Buffer.from('%PDF-1.4').toString('base64'),
          },
        ],
      },
    ]);

    const cancelRes = await req(s.app, 'POST', path, {
      leaseId,
      requestId: 'fc-2',
      canceled: true,
    });
    expect(cancelRes.status).toBe(200);
    expect(sent[1]).toEqual({
      type: 'browser.filechooser.respond',
      requestId: 'fc-2',
      scopeKey,
      canceled: true,
      files: [],
    });
  });
});
