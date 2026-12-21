import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createFetchPresenceTransport,
  createPresenceReporter,
  loadOrCreateDesktopClientId,
  type ServerPresenceDeletePayload,
  type ServerPresencePostPayload,
} from '../src/node/client-host/presence.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('client-host presence reporter', () => {
  test('persists a stable desktop client id across reloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-nsh-presence-'));
    tempDirs.push(dir);
    const idPath = join(dir, 'desktop-client-id');
    const first = loadOrCreateDesktopClientId(idPath, 'darwin');
    const second = loadOrCreateDesktopClientId(idPath, 'darwin');
    expect(first).toBe(second);
    expect(first.startsWith('nsh-mac-')).toBe(true);
  });

  test('dedupes identical states, throttles bursts, and sends strict server schema payloads', async () => {
    let clock = 1_000;
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    const posted: Array<{ teamId: string; payload: ServerPresencePostPayload }> = [];
    const cleared: Array<{ teamId: string; payload: ServerPresenceDeletePayload }> = [];

    const reporter = createPresenceReporter({
      clientId: 'nsh-mac-0001',
      teamId: 'team_1',
      throttleMs: 1_000,
      idleBucketSec: 15,
      now: () => clock,
      setTimer(cb) {
        const id = nextTimerId++;
        timers.set(id, cb);
        return id;
      },
      clearTimer(id) {
        timers.delete(id);
      },
      transport: {
        async post(teamId, payload) {
          posted.push({ teamId, payload });
        },
        async clear(teamId, payload) {
          cleared.push({ teamId, payload });
        },
      },
    });

    await reporter.report({
      focused: true,
      mainWindowOpen: true,
      locked: false,
      sleeping: false,
      systemIdleSec: 3,
      activeThreadId: 'todo_1',
      canNotify: true,
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({
      teamId: 'team_1',
      payload: {
        clientId: 'nsh-mac-0001',
        kind: 'desktop',
        focused: true,
        activeThreadId: 'todo_1',
        screenLocked: false,
        systemIdleSec: 0,
        canNotify: true,
        seq: 1_000,
      },
    });

    clock += 200;
    await reporter.report({
      focused: true,
      mainWindowOpen: true,
      locked: false,
      sleeping: false,
      systemIdleSec: 8,
      activeThreadId: 'todo_1',
      canNotify: true,
    });
    expect(posted).toHaveLength(1);

    clock += 100;
    await reporter.report({
      focused: false,
      mainWindowOpen: true,
      locked: true,
      sleeping: false,
      systemIdleSec: 20,
      activeThreadId: 'todo_1',
      canNotify: true,
    });
    await reporter.report({
      focused: true,
      mainWindowOpen: true,
      locked: false,
      sleeping: true,
      systemIdleSec: 35,
      activeThreadId: 'todo_1',
      canNotify: true,
    });
    expect(posted).toHaveLength(1);
    expect(timers.size).toBe(1);

    clock += 1_000;
    for (const cb of [...timers.values()]) cb();
    await Promise.resolve();
    expect(posted).toHaveLength(2);
    expect(posted[1]?.payload).toEqual({
      clientId: 'nsh-mac-0001',
      kind: 'desktop',
      focused: false,
      activeThreadId: 'todo_1',
      screenLocked: true,
      systemIdleSec: 30,
      canNotify: true,
      seq: 2_300,
    });

    await reporter.clear();
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toEqual({
      teamId: 'team_1',
      payload: {
        clientId: 'nsh-mac-0001',
        seq: 2_301,
      },
    });
  });

  test('fetch transport targets /api/teams/:id/presence with POST and DELETE', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const transport = createFetchPresenceTransport({
      baseUrl: 'http://127.0.0.1:8787/',
      getAuthHeaders: () => ({ authorization: 'Bearer test-token' }),
      fetchImpl,
    });

    await transport.post('team_abc', {
      clientId: 'nsh-mac-0001',
      kind: 'desktop',
      focused: true,
      activeThreadId: null,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 42,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/api/teams/team_abc/presence',
      expect.objectContaining({ method: 'POST' }),
    );

    await transport.clear('team_abc', { clientId: 'nsh-mac-0001', seq: 43 });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/api/teams/team_abc/presence',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
