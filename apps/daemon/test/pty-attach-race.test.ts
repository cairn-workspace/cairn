import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  PtySessionManager,
  type PtyWebSocketLike,
} from '../src/machine/pty/pty-session-manager.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeFakeSocket(): PtyWebSocketLike & {
  sent: Array<string | Buffer | Uint8Array>;
  closedWith: Array<{ code?: number; reason?: string }>;
} {
  let state = 1;
  const sent: Array<string | Buffer | Uint8Array> = [];
  const closedWith: Array<{ code?: number; reason?: string }> = [];
  return {
    get readyState() {
      return state;
    },
    sent,
    closedWith,
    send(data) {
      sent.push(data);
    },
    close(code, reason) {
      state = 3;
      closedWith.push({ code, reason });
    },
  };
}

describe('PtySessionManager.attach concurrency and disposeAll race', () => {
  const dirs: string[] = [];
  const managers: PtySessionManager[] = [];
  const pidsToReap = new Set<number>();

  afterEach(async () => {
    while (managers.length > 0) {
      await managers
        .pop()
        ?.disposeAll()
        .catch(() => {});
    }
    for (const pid of pidsToReap) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    pidsToReap.clear();
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function createManager(): PtySessionManager {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-pty-race-'));
    dirs.push(dir);
    const mgr = new PtySessionManager({
      defaultWorkspacesDir: dir,
      shellBin: '/bin/sh',
      shellArgs: [],
    });
    managers.push(mgr);
    return mgr;
  }

  test("a shell asked for ~ starts in this user's home folder", async () => {
    const socket = makeFakeSocket();
    const shell = await createManager().attach({ sessionKey: 'home', cwd: '~' }, socket);
    shell.handleMessage('pwd -P\n', false);
    await expect.poll(() => socket.sent.map(String).join('')).toContain(realpathSync(homedir()));
  });

  test('concurrent attach on the same sessionKey serializes without spawning duplicate orphan PTYs', async () => {
    const mgr = createManager();
    const ws1 = makeFakeSocket();
    const ws2 = makeFakeSocket();

    const [first, second] = await Promise.all([
      mgr.attach({ sessionKey: 'same-key', cols: 80, rows: 24 }, ws1),
      mgr.attach({ sessionKey: 'same-key', cols: 80, rows: 24 }, ws2),
    ]);
    pidsToReap.add(first.shellPid);
    pidsToReap.add(second.shellPid);

    expect(first.reattached).toBe(false);
    expect(second.reattached).toBe(true);
    expect(second.shellPid).toBe(first.shellPid);
    expect(ws1.closedWith[0]?.code).toBe(4001);
    expect(mgr.activeCount).toBe(1);

    await mgr.disposeAll();
    expect(mgr.activeCount).toBe(0);
    expect(isPidAlive(first.shellPid)).toBe(false);
  });

  test('attach racing with closeSession and disposeAll never spawns a leaked PTY after disposeAll', async () => {
    const mgr = createManager();
    const wsA = makeFakeSocket();
    const wsB = makeFakeSocket();

    const initial = await mgr.attach({ sessionKey: 'dispose-race', cols: 80, rows: 24 }, wsA);
    pidsToReap.add(initial.shellPid);

    const closeP = mgr.closeSession('dispose-race', 'test_close');
    const attachP = mgr
      .attach({ sessionKey: 'dispose-race', cols: 80, rows: 24 }, wsB)
      .then((res) => {
        pidsToReap.add(res.shellPid);
        return { ok: true as const, res };
      })
      .catch((error: unknown) => ({ ok: false as const, error }));
    const disposeP = mgr.disposeAll();

    const [, attachResult] = await Promise.all([closeP, attachP, disposeP]);

    expect(attachResult.ok).toBe(false);
    expect(mgr.activeCount).toBe(0);
    expect(isPidAlive(initial.shellPid)).toBe(false);
  });
});
