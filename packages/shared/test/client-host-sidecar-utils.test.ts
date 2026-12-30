import { createServer } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  allocatePreferredServerPort,
  ensureSidecarAccessToken,
  killProcessGroupOnHost,
  runSidecarBestEffort,
  signalProcessAndChild,
  warnSidecar,
} from '../src/node/client-host/sidecar-utils.js';
import { ACCESS_TOKEN_FILE_NAME, formatAccessTokenFile } from '../src/tools/access-token-file.js';

function bindServer(host: string): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen({ port: 0, host }, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('expected numeric port')));
        return;
      }
      resolve({
        port: address.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe('client-host sidecar-utils', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('allocatePreferredServerPort returns preferred port when free and falls back when busy or out of range', async () => {
    const probe = await bindServer('0.0.0.0');
    const freePort = probe.port;
    await probe.close();

    expect(await allocatePreferredServerPort(freePort)).toBe(freePort);

    const busyLoopback = await bindServer('127.0.0.1');
    try {
      const fallback = await allocatePreferredServerPort(busyLoopback.port);
      expect(fallback).toBeGreaterThan(0);
      expect(fallback).not.toBe(busyLoopback.port);
    } finally {
      await busyLoopback.close();
    }

    const busyWildcard = await bindServer('0.0.0.0');
    try {
      const fallback = await allocatePreferredServerPort(busyWildcard.port);
      expect(fallback).toBeGreaterThan(0);
      expect(fallback).not.toBe(busyWildcard.port);
    } finally {
      await busyWildcard.close();
    }

    for (const invalid of [0, -1, 70000, 8787.5]) {
      const port = await allocatePreferredServerPort(invalid);
      expect(Number.isInteger(port)).toBe(true);
      expect(port).toBeGreaterThan(0);
      expect(port).toBeLessThanOrEqual(65535);
    }
  });

  test('ensureSidecarAccessToken uses platform path semantics, reuses valid tokens, and regenerates corrupt ones', () => {
    const files = new Map<string, string>();
    const readPaths: string[] = [];
    const writePaths: string[] = [];
    const fs = {
      readText: (filePath: string) => {
        readPaths.push(filePath);
        return files.get(filePath) ?? null;
      },
      writeTextPrivate: (filePath: string, content: string) => {
        writePaths.push(filePath);
        files.set(filePath, content);
      },
    };

    const winHome = 'C:\\Users\\demo\\.cairn';
    const winTokenPath = `${winHome}\\${ACCESS_TOKEN_FILE_NAME}`;
    const validToken = 'a'.repeat(64);
    files.set(winTokenPath, formatAccessTokenFile(validToken));

    expect(ensureSidecarAccessToken(winHome, fs, 'win32')).toBe(validToken);
    expect(readPaths).toContain(winTokenPath);
    expect(writePaths).toHaveLength(0);

    const posixHome = '/tmp/cairn-home';
    const posixTokenPath = `${posixHome}/${ACCESS_TOKEN_FILE_NAME}`;
    files.set(posixTokenPath, 'corrupt-token-file');

    const regenerated = ensureSidecarAccessToken(posixHome, fs, 'linux');
    expect(regenerated).toMatch(/^[0-9a-f]{64}$/);
    expect(writePaths).toEqual([posixTokenPath]);
  });

  test('warnSidecar and runSidecarBestEffort suppress ESRCH and log other errors', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const esrch = Object.assign(new Error('no such process'), { code: 'ESRCH' });

    warnSidecar('kill child', esrch, { pid: 123 });
    expect(warnSpy).not.toHaveBeenCalled();

    runSidecarBestEffort(
      'kill child',
      () => {
        throw new Error('permission denied');
      },
      { pid: 456 },
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('[sidecar] kill child', {
      pid: 456,
      err: 'permission denied',
    });

    warnSidecar('raw error', 'string failure');
    expect(warnSpy).toHaveBeenCalledWith('[sidecar] raw error', {
      err: 'string failure',
    });
  });

  test('killProcessGroupOnHost targets negative pid on POSIX and falls back on group error', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    killProcessGroupOnHost(12345, 'SIGTERM');
    if (process.platform === 'win32') {
      expect(killSpy).toHaveBeenCalledWith(12345, 'SIGTERM');
    } else {
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(-12345, 'SIGTERM');
    }

    killSpy.mockReset();
    killSpy.mockImplementationOnce(() => {
      throw new Error('EPERM');
    });
    killSpy.mockImplementationOnce(() => true);

    killProcessGroupOnHost(23456, 'SIGKILL');
    if (process.platform !== 'win32') {
      expect(killSpy).toHaveBeenNthCalledWith(1, -23456, 'SIGKILL');
      expect(killSpy).toHaveBeenNthCalledWith(2, 23456, 'SIGKILL');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    }
  });

  test('signalProcessAndChild invokes both killGroup and killChild even if one throws', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const killGroup = vi.fn(() => {
      throw new Error('group gone');
    });
    const killChild = vi.fn();

    signalProcessAndChild('SIGTERM', 9876, killGroup, killChild);
    expect(killGroup).toHaveBeenCalledWith(9876, 'SIGTERM');
    expect(killChild).toHaveBeenCalledWith('SIGTERM');
  });
});
