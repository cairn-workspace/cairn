import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import {
  GUI_PROBE_TIMEOUT_MS,
  GUI_PROBE_TTL_MS,
  killInFlightPick,
  pickFolder,
  probeGuiSession,
} from '../src/services/projects/fs-pick.js';
import { bootServer, req } from './helpers.js';

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return {
    ...orig,
    spawn: vi.fn((...args: Parameters<typeof orig.spawn>) => orig.spawn(...args)),
  };
});

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

function setPlatform(value: NodeJS.Platform): () => void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  return () => {
    if (original) Object.defineProperty(process, 'platform', original);
  };
}

function hasGuiSession(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    return execFileSync('launchctl', ['managername'], { encoding: 'utf8' }).trim() === 'Aqua';
  } catch {
    return false;
  }
}

const s = bootServer();
afterAll(() => s.dispose());

describe.skipIf(hasGuiSession())(
  'POST /api/fs/pick -- the missing-capability degraded surface (S1/S2)',
  () => {
    test('probe fails -> 422 + reason unavailable, wire shape {error, reason} exact', async () => {
      const res = await req(s.app, 'POST', '/api/fs/pick');
      expect(res.status).toBe(422);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['error', 'reason']);
      expect(body.reason).toBe('unavailable');
      expect(typeof body.error).toBe('string');
    });
  },
);

describe('POST /api/fs/pick -- authentication', () => {
  test('anonymous caller gets 401 while paired device passes auth', async () => {
    const authed = bootServer({ authToken: 'owner-secret-0123456789abcdef' });
    try {
      const anon = await authed.app.request('/api/fs/pick', { method: 'POST' });
      expect(anon.status).toBe(401);
    } finally {
      authed.dispose();
    }
  });
});

describe('services/fs-pick unit paths', () => {
  const mockedSpawn = vi.mocked(spawn);

  afterEach(() => {
    killInFlightPick();
    vi.useRealTimers();
    mockedSpawn.mockReset();
  });

  test('probeGuiSession returns false off darwin without spawning', async () => {
    const restore = setPlatform('linux');
    try {
      expect(await probeGuiSession()).toBe(false);
      expect(mockedSpawn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test('probeGuiSession distinguishes Aqua, non-Aqua, and spawn errors on darwin', async () => {
    const restore = setPlatform('darwin');
    try {
      const aquaChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(aquaChild as never);
      const aquaPromise = probeGuiSession();
      aquaChild.stdout.emit('data', Buffer.from('Aqua\n'));
      aquaChild.emit('close', 0);
      expect(await aquaPromise).toBe(true);

      killInFlightPick();
      const bgChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(bgChild as never);
      const bgPromise = probeGuiSession();
      bgChild.stdout.emit('data', Buffer.from('Background\n'));
      bgChild.emit('close', 0);
      expect(await bgPromise).toBe(false);

      killInFlightPick();
      const errChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(errChild as never);
      const errPromise = probeGuiSession();
      errChild.emit('error', new Error('ENOENT'));
      expect(await errPromise).toBe(false);
    } finally {
      restore();
    }
  });

  test('pickFolder returns selected path, null on cancel, and formats stderr/stdout/fallback errors', async () => {
    const restore = setPlatform('darwin');
    const queueAqua = () => {
      const probe = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(probe as never);
      queueMicrotask(() => {
        probe.stdout.emit('data', Buffer.from('Aqua\n'));
        probe.emit('close', 0);
      });
    };
    try {
      queueAqua();
      const okChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(okChild as never);
      const okPromise = pickFolder('en');
      await new Promise((r) => setTimeout(r, 0));
      okChild.stdout.emit('data', Buffer.from('PATH:/Users/test/repo\n'));
      okChild.emit('close', 0);
      expect(await okPromise).toBe('/Users/test/repo');

      const cancelChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(cancelChild as never);
      const cancelPromise = pickFolder('zh');
      await new Promise((r) => setTimeout(r, 0));
      cancelChild.stdout.emit('data', Buffer.from('ERR:-128\n'));
      cancelChild.emit('close', 0);
      expect(await cancelPromise).toBeNull();

      const stderrChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(stderrChild as never);
      const stderrPromise = pickFolder('en');
      await new Promise((r) => setTimeout(r, 0));
      stderrChild.stderr.emit('data', Buffer.from('osascript boom\n'));
      stderrChild.emit('close', 1);
      await expect(stderrPromise).rejects.toMatchObject({
        status: 422,
        reason: 'unavailable',
        message: 'folder pick failed: osascript boom',
      });

      const outErrChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(outErrChild as never);
      const outErrPromise = pickFolder('en');
      await new Promise((r) => setTimeout(r, 0));
      outErrChild.stdout.emit('data', Buffer.from('ERR:-1700\n'));
      outErrChild.emit('close', 0);
      await expect(outErrPromise).rejects.toMatchObject({
        status: 422,
        reason: 'unavailable',
        message: 'folder pick failed: ERR:-1700',
      });

      const emptyErrChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(emptyErrChild as never);
      const emptyErrPromise = pickFolder('en');
      await new Promise((r) => setTimeout(r, 0));
      emptyErrChild.emit('close', 1);
      await expect(emptyErrPromise).rejects.toMatchObject({
        status: 422,
        reason: 'unavailable',
        message: 'folder pick failed: unknown osascript outcome',
      });
    } finally {
      restore();
    }
  });

  test('pickFolder rejects concurrent calls with 409 busy and killInFlightPick clears active child', async () => {
    const restore = setPlatform('darwin');
    const queueAqua = () => {
      const probe = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(probe as never);
      queueMicrotask(() => {
        probe.stdout.emit('data', Buffer.from('Aqua\n'));
        probe.emit('close', 0);
      });
    };
    try {
      expect(() => killInFlightPick()).not.toThrow();

      queueAqua();
      const firstChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(firstChild as never);
      const firstPromise = pickFolder('en');
      await new Promise((r) => setTimeout(r, 0));

      await expect(pickFolder('en')).rejects.toMatchObject({
        status: 409,
        reason: 'busy',
      });

      killInFlightPick();
      expect(firstChild.kill).toHaveBeenCalledWith('SIGKILL');
      firstChild.stdout.emit('data', Buffer.from('ERR:-128\n'));
      firstChild.emit('close', 0);
      expect(await firstPromise).toBeNull();
    } finally {
      restore();
    }
  });

  test('pickFolder watchdog kills hung osascript and throws timeout error', async () => {
    const restore = setPlatform('darwin');
    vi.useFakeTimers();
    try {
      const probe = makeFakeChild();
      const hungChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(probe as never).mockReturnValueOnce(hungChild as never);
      const pickPromise = pickFolder('en');
      const handled = pickPromise.catch((err) => err);
      probe.stdout.emit('data', Buffer.from('Aqua\n'));
      probe.emit('close', 0);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(hungChild.kill).toHaveBeenCalledWith('SIGKILL');
      hungChild.emit('close', 137);
      const err = await handled;
      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({
        status: 422,
        reason: 'unavailable',
        message: 'folder pick timed out (watchdog)',
      });
    } finally {
      restore();
    }
  });

  test('probeGuiSession caches results for 60s, deduplicates concurrent probes, and refreshes after TTL', async () => {
    const restore = setPlatform('darwin');
    vi.useFakeTimers();
    try {
      const firstChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(firstChild as never);
      const p1 = probeGuiSession();
      const p2 = probeGuiSession();
      expect(mockedSpawn).toHaveBeenCalledTimes(1);
      firstChild.stdout.emit('data', Buffer.from('Aqua\n'));
      firstChild.emit('close', 0);
      expect(await Promise.all([p1, p2])).toEqual([true, true]);

      await vi.advanceTimersByTimeAsync(GUI_PROBE_TTL_MS - 1);
      expect(await probeGuiSession()).toBe(true);
      expect(mockedSpawn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      const secondChild = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(secondChild as never);
      const refreshed = probeGuiSession();
      secondChild.stdout.emit('data', Buffer.from('Background\n'));
      secondChild.emit('close', 0);
      expect(await refreshed).toBe(false);
      expect(mockedSpawn).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  test('probeGuiSession kills hung launchctl with SIGKILL after 1500ms and non-darwin does not poison darwin cache', async () => {
    const restoreLinux = setPlatform('linux');
    try {
      expect(await probeGuiSession()).toBe(false);
    } finally {
      restoreLinux();
    }

    const restoreDarwin = setPlatform('darwin');
    vi.useFakeTimers();
    try {
      const hung = makeFakeChild();
      mockedSpawn.mockReturnValueOnce(hung as never);
      const probePromise = probeGuiSession();
      await vi.advanceTimersByTimeAsync(GUI_PROBE_TIMEOUT_MS);
      expect(hung.kill).toHaveBeenCalledWith('SIGKILL');
      expect(await probePromise).toBe(false);
      expect(mockedSpawn).toHaveBeenCalledTimes(1);
    } finally {
      restoreDarwin();
    }
  });
});
