import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  activeConnectionOf,
  addRemoteConnection,
  InsecureRemoteUrlError,
  LOCAL_CONNECTION_ID,
  normalizeRemoteUrl,
  readConnectionCatalog,
  removeRemoteConnection,
  runnerHomeForConnection,
  setActiveConnection,
} from '../src/connections.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-conn-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('desktop connection catalog', () => {
  test('defaults to local connection and normalizes remote URLs', () => {
    const dir = tempDir();
    const initial = readConnectionCatalog(dir);
    expect(activeConnectionOf(initial)).toEqual({ kind: 'local', id: LOCAL_CONNECTION_ID });
    expect(normalizeRemoteUrl('https://mac-mini.tailnet.ts.net:8787/app/')).toBe(
      'https://mac-mini.tailnet.ts.net:8787',
    );
    expect(() => normalizeRemoteUrl('ftp://invalid')).toThrow();
  });

  test('a remote host is https; plain http is taken only for this computer', () => {
    for (const loopback of [
      'http://localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]:8787',
    ]) {
      expect(normalizeRemoteUrl(loopback)).toBe(loopback);
    }
    for (const remote of ['http://100.64.0.21:8787', 'http://mac-mini.tailnet.ts.net:8787']) {
      expect(() => normalizeRemoteUrl(remote)).toThrow(InsecureRemoteUrlError);
    }
  });

  test('a host saved earlier over plain http stays in the catalog', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'connections.json'),
      JSON.stringify({
        activeId: 'remote-old',
        items: [{ id: 'remote-old', name: 'Mac mini', url: 'http://100.64.0.21:8787/app' }],
      }),
    );
    expect(activeConnectionOf(readConnectionCatalog(dir))).toEqual({
      kind: 'remote',
      id: 'remote-old',
      name: 'Mac mini',
      url: 'http://100.64.0.21:8787',
    });
  });

  test('adds, switches, isolates runner homes, and removes remote connections', () => {
    const dir = tempDir();
    const { added } = addRemoteConnection(dir, {
      name: 'Mac mini',
      url: 'https://mac-mini.tailnet.ts.net/',
    });
    const switched = setActiveConnection(dir, added.id);
    expect(activeConnectionOf(switched)).toEqual({
      kind: 'remote',
      id: added.id,
      name: 'Mac mini',
      url: 'https://mac-mini.tailnet.ts.net',
    });

    const baseRunner = join(dir, 'base-runner');
    expect(runnerHomeForConnection(baseRunner, dir, LOCAL_CONNECTION_ID)).toBe(baseRunner);
    expect(runnerHomeForConnection(baseRunner, dir, added.id)).toBe(
      join(dir, 'runner-homes', added.id),
    );

    const afterRemove = removeRemoteConnection(dir, added.id);
    expect(activeConnectionOf(afterRemove)).toEqual({ kind: 'local', id: LOCAL_CONNECTION_ID });
  });
});
