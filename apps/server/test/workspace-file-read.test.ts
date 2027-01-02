import { afterEach, describe, expect, it, vi } from 'vitest';
import { MachineWakeHub } from '../src/machines/machine-wake-hub.js';
import {
  acceptWorkspaceFile,
  requestWorkspaceFile,
} from '../src/runtime/tasks/workspace-file-read.js';

function createFakeHub(initialConn: Record<string, string | undefined> = { m1: 'conn-1' }) {
  const connections = new Map<string, string | undefined>(Object.entries(initialConn));
  const disconnectListeners = new Set<(id: string) => void>();
  const pushed: Array<{
    teamId: string;
    machineId: string;
    connectionId: string;
    requestId: string;
  }> = [];
  let pushOk = true;
  const hub = new MachineWakeHub();
  vi.spyOn(hub, 'connectionId').mockImplementation((id: string) => connections.get(id));
  vi.spyOn(hub, 'onDisconnect').mockImplementation((fn: (id: string) => void) => {
    disconnectListeners.add(fn);
    return () => disconnectListeners.delete(fn);
  });
  vi.spyOn(hub, 'pushWorkspaceFileRead').mockImplementation(
    (teamId: string, machineId: string, connectionId: string, payload: { requestId: string }) => {
      pushed.push({ teamId, machineId, connectionId, requestId: payload.requestId });
      return pushOk;
    },
  );
  return {
    hub,
    pushed,
    setConn: (id: string, conn: string | undefined) => connections.set(id, conn),
    setPushOk: (ok: boolean) => {
      pushOk = ok;
    },
    disconnect: (id: string) => {
      for (const fn of [...disconnectListeners]) fn(id);
    },
  };
}

describe('workspace-file-read', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns offline when disconnected or push fails and unavailable when pre-aborted', async () => {
    const { hub } = createFakeHub({});
    const ac = new AbortController();
    expect(
      await requestWorkspaceFile(
        hub,
        { teamId: 't1', machineId: 'm1', workspace: '/w' },
        'a.ts',
        ac.signal,
      ),
    ).toEqual({ status: 'offline' });

    const online = createFakeHub({ m1: 'c1' });
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await requestWorkspaceFile(
        online.hub,
        { teamId: 't1', machineId: 'm1', workspace: '/w' },
        'a.ts',
        aborted.signal,
      ),
    ).toEqual({ status: 'unavailable' });
    expect(online.pushed).toHaveLength(0);

    online.setPushOk(false);
    expect(
      await requestWorkspaceFile(
        online.hub,
        { teamId: 't1', machineId: 'm1', workspace: '/w' },
        'a.ts',
        ac.signal,
      ),
    ).toEqual({ status: 'offline' });
  });

  it('enforces machine/connection binding on acceptWorkspaceFile and per-machine cap of 4', async () => {
    const { hub, pushed, setConn } = createFakeHub({ m1: 'c1' });
    const ac = new AbortController();
    const p1 = requestWorkspaceFile(
      hub,
      { teamId: 't1', machineId: 'm1', workspace: '/w' },
      '1.ts',
      ac.signal,
    );
    const p2 = requestWorkspaceFile(
      hub,
      { teamId: 't1', machineId: 'm1', workspace: '/w' },
      '2.ts',
      ac.signal,
    );
    const p3 = requestWorkspaceFile(
      hub,
      { teamId: 't1', machineId: 'm1', workspace: '/w' },
      '3.ts',
      ac.signal,
    );
    const p4 = requestWorkspaceFile(
      hub,
      { teamId: 't1', machineId: 'm1', workspace: '/w' },
      '4.ts',
      ac.signal,
    );
    expect(
      await requestWorkspaceFile(
        hub,
        { teamId: 't1', machineId: 'm1', workspace: '/w' },
        '5.ts',
        ac.signal,
      ),
    ).toEqual({ status: 'unavailable' });

    const req1 = pushed[0]?.requestId ?? '';
    expect(
      acceptWorkspaceFile(hub, 'wrong', req1, { connectionId: 'c1', result: { status: 'gone' } }),
    ).toBe(false);
    expect(
      acceptWorkspaceFile(hub, 'm1', req1, { connectionId: 'wrong', result: { status: 'gone' } }),
    ).toBe(false);
    setConn('m1', 'c2');
    expect(
      acceptWorkspaceFile(hub, 'm1', req1, { connectionId: 'c1', result: { status: 'gone' } }),
    ).toBe(false);
    expect(
      acceptWorkspaceFile(hub, 'm1', req1, { connectionId: 'c2', result: { status: 'gone' } }),
    ).toBe(false);
    setConn('m1', 'c1');
    expect(
      acceptWorkspaceFile(hub, 'm1', req1, {
        connectionId: 'c1',
        result: { status: 'ok', text: 'abc' },
      }),
    ).toBe(true);
    expect(
      acceptWorkspaceFile(hub, 'm1', req1, { connectionId: 'c1', result: { status: 'gone' } }),
    ).toBe(false);
    expect(await p1).toEqual({ status: 'ok', text: 'abc' });

    ac.abort();
    expect(await Promise.all([p2, p3, p4])).toEqual([
      { status: 'unavailable' },
      { status: 'unavailable' },
      { status: 'unavailable' },
    ]);
  });

  it('resolves offline on matching machine disconnect and unavailable on timeout', async () => {
    vi.useFakeTimers();
    const { hub, disconnect } = createFakeHub({ m1: 'c1', m2: 'c2' });
    const ac = new AbortController();
    const p1 = requestWorkspaceFile(
      hub,
      { teamId: 't1', machineId: 'm1', workspace: '/w' },
      'a.ts',
      ac.signal,
    );
    const p2 = requestWorkspaceFile(
      hub,
      { teamId: 't1', machineId: 'm2', workspace: '/w' },
      'b.ts',
      ac.signal,
    );

    disconnect('m1');
    expect(await p1).toEqual({ status: 'offline' });

    await vi.advanceTimersByTimeAsync(6_000);
    expect(await p2).toEqual({ status: 'unavailable' });
  });
});
