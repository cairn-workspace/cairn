import { chiefIdFormat } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, computer, machine } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { BrowserScreenGateway } from '../src/services/browser-screen.js';
import { bootServer, req, type TestServer } from './helpers.js';

let s: TestServer;
let gateway: BrowserScreenGateway | undefined;
let disconnect: (() => void) | undefined;

function boot() {
  s = bootServer();
  const ownerChief = chiefIdFormat(s.user.id, s.team.id);
  s.db
    .insert(chief)
    .values({ id: ownerChief, userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(machine)
    .values({
      id: 'browser-machine',
      teamId: s.team.id,
      name: 'browser',
      tokenHash: hashCredential('browser-owner-token'),
      capabilities: { mcpServers: [], skills: [], agentBrowserStream: true },
    })
    .run();
  s.db
    .insert(computer)
    .values({
      id: 'browser-computer',
      teamId: s.team.id,
      machineId: 'browser-machine',
      kind: 'browser',
      scopeKey: `browser:${ownerChief}`,
      providerRef: 'test-browser',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  gateway = new BrowserScreenGateway({
    db: s.db,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
  });
  disconnect = s.machineHub.subscribeMachine(s.team.id, 'browser-machine', () => {});
}

afterEach(() => {
  gateway?.close();
  gateway = undefined;
  disconnect?.();
  disconnect = undefined;
  s?.dispose();
});

describe('browser screen ownership', () => {
  test('another team member cannot open or control the owner agent browser', () => {
    boot();
    for (const call of [
      () => gateway?.open(s.team.id, 'other-member', 'browser-computer', { kind: 'view' }),
      () => gateway?.acquireControl(s.team.id, 'other-member', 'browser-computer'),
    ]) {
      expect(call).toThrow(expect.objectContaining({ status: 404 }));
    }
  });

  test('the owner still opens their own agent browser', () => {
    boot();
    expect(gateway?.open(s.team.id, s.user.id, 'browser-computer', { kind: 'view' })).toBeTruthy();
  });

  test('a non-owner gets 404 from the browser-action route', async () => {
    boot();
    s.ctx.user = { ...s.ctx.user, id: 'other-member' };
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/computers/browser-computer/browser-action`,
      { action: 'reload' },
    );
    expect(res.status).toBe(404);
  });
});
