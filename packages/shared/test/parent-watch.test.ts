import { spawn } from 'node:child_process';
import { expect, test, vi } from 'vitest';
import {
  parentPidFromEnv,
  pidAlive,
  processLiveness,
  processStartTime,
  watchParentProcess,
} from '../src/node/parent-watch.js';

const ENV_KEY = 'CAIRN_PARENT_PID';

test('parentPidFromEnv parses a positive integer pid and rejects junk', () => {
  expect(parentPidFromEnv({ [ENV_KEY]: '1234' })).toBe(1234);
  expect(parentPidFromEnv({})).toBeNull();
  expect(parentPidFromEnv({ [ENV_KEY]: '0' })).toBeNull();
  expect(parentPidFromEnv({ [ENV_KEY]: '-5' })).toBeNull();
  expect(parentPidFromEnv({ [ENV_KEY]: 'abc' })).toBeNull();
  expect(parentPidFromEnv({ [ENV_KEY]: '12.5' })).toBeNull();
});

test('pidAlive sees pid 1 as alive even without signal permission', () => {
  expect(pidAlive(1)).toBe(true);
});

test('pidAlive reports a reaped child as dead', { timeout: 20_000 }, async () => {
  const parent = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((done) => parent.once('exit', done));
  expect(pidAlive(parent.pid as number)).toBe(false);
});

test('a parent that exits fires onDead once', { timeout: 20_000 }, async () => {
  const parent = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  expect(parent.pid).toBeTypeOf('number');
  const exited = new Promise((done) => parent.once('exit', done));
  let calls = 0;
  const stop = watchParentProcess({
    pid: parent.pid as number,
    intervalMs: 10,
    onDead: () => {
      calls += 1;
    },
  });
  try {
    parent.stdin.end();
    await exited;
    await vi.waitFor(() => {
      expect(calls).toBe(1);
    });
  } finally {
    stop();
  }
});

test('onDead fires at most once across subsequent poll intervals', () => {
  vi.useFakeTimers();
  try {
    let alive = true;
    let calls = 0;
    const stop = watchParentProcess({
      pid: 999_999,
      intervalMs: 10,
      isAlive: () => alive,
      onDead: () => {
        calls += 1;
      },
    });
    try {
      vi.advanceTimersByTime(30);
      expect(calls).toBe(0);
      alive = false;
      vi.advanceTimersByTime(100);
      expect(calls).toBe(1);
    } finally {
      stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

test('a live parent never fires onDead', () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const stop = watchParentProcess({
      pid: process.pid,
      intervalMs: 10,
      onDead: () => {
        calls += 1;
      },
    });
    try {
      vi.advanceTimersByTime(100);
      expect(calls).toBe(0);
    } finally {
      stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

test('a parent that is already dead fires onDead immediately', { timeout: 20_000 }, async () => {
  const parent = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((done) => parent.once('exit', done));
  let calls = 0;
  const stop = watchParentProcess({
    pid: parent.pid as number,
    intervalMs: 10_000,
    onDead: () => {
      calls += 1;
    },
  });
  try {
    expect(calls).toBe(1);
  } finally {
    stop();
  }
});

test('processLiveness distinguishes alive, gone, and unknown errors', () => {
  const killSpy = vi.spyOn(process, 'kill');
  try {
    killSpy.mockImplementationOnce(() => true);
    expect(processLiveness(42)).toBe('alive');

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error('perm'), { code: 'EPERM' });
    });
    expect(processLiveness(42)).toBe('alive');

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    expect(processLiveness(42)).toBe('gone');

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error('inval'), { code: 'EINVAL' });
    });
    expect(processLiveness(42)).toBe('unknown');
  } finally {
    killSpy.mockRestore();
  }
});

test('processStartTime returns a start token for current process and suppresses ENOENT warning', () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const token = processStartTime(process.pid);
    if (process.platform === 'linux') {
      expect(token).toMatch(/^\d+$/);
    } else if (process.platform === 'darwin') {
      expect(token).toBeTypeOf('string');
      expect((token ?? '').length).toBeGreaterThan(0);
    } else {
      expect(token).toBeNull();
    }

    expect(processStartTime(999_999_999)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  } finally {
    warnSpy.mockRestore();
  }
});

test('watchParentProcess fires onDead when ppid reparents away from watched parent pid', () => {
  vi.useFakeTimers();
  try {
    let ppid = 5000;
    let calls = 0;
    const stop = watchParentProcess({
      pid: 5000,
      intervalMs: 10,
      isAlive: () => true,
      getPpid: () => ppid,
      onDead: () => {
        calls += 1;
      },
    });
    try {
      vi.advanceTimersByTime(30);
      expect(calls).toBe(0);
      ppid = 1;
      vi.advanceTimersByTime(20);
      expect(calls).toBe(1);
    } finally {
      stop();
    }

    let otherPpid = 4000;
    let otherCalls = 0;
    const stopOther = watchParentProcess({
      pid: 5000,
      intervalMs: 10,
      isAlive: () => true,
      getPpid: () => otherPpid,
      onDead: () => {
        otherCalls += 1;
      },
    });
    try {
      otherPpid = 1;
      vi.advanceTimersByTime(30);
      expect(otherCalls).toBe(0);
    } finally {
      stopOther();
    }
  } finally {
    vi.useRealTimers();
  }
});
