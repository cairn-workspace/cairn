import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  AGENT_BROWSER_TARGETS,
  AGENT_BROWSER_VERSION,
  CHROME_FOR_TESTING_VERSION,
  CHROME_TARGETS,
  createAgentBrowserManaged,
  createChromeManaged,
} from '../src/backend/agent-browser-managed.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const SCRIPT = Buffer.from(`#!/bin/sh\necho "agent-browser ${AGENT_BROWSER_VERSION}"\n`);

function stubFetch(body: Buffer): typeof fetch {
  return (async () => new Response(new Uint8Array(body), { status: 200 })) as typeof fetch;
}

function install(sha256: string, fetchImpl: typeof fetch) {
  const root = makeTestTempDir('agent-browser-managed-');
  dirs.push(root);
  return {
    root,
    runtime: createAgentBrowserManaged({
      root,
      platform: 'linux',
      arch: 'x64',
      baseUrl: 'https://downloads.example.test/v1',
      targets: {
        'linux-x64': { asset: 'agent-browser-linux-x64', sha256, binary: 'agent-browser' },
      },
      fetchImpl,
    }),
  };
}

describe('built-in agent browser install', () => {
  test('a download whose checksum differs from the pinned one is never installed', async () => {
    const { runtime } = install('0'.repeat(64), stubFetch(SCRIPT));
    expect(await runtime.ensure()).toBeNull();
    expect(runtime.current()).toBeNull();
  });

  test('a download matching the pinned checksum is installed and answers its version', async () => {
    const sha = createHash('sha256').update(SCRIPT).digest('hex');
    const { runtime, root } = install(sha, stubFetch(SCRIPT));
    expect((await runtime.checkForUpdate({ force: true })).availableVersion).toBeNull();
    const installed = await runtime.ensure();
    expect(installed?.version).toBe(AGENT_BROWSER_VERSION);
    expect(existsSync(installed?.binPath ?? join(root, 'missing'))).toBe(true);
  });

  test('the pinned tables cover the same platforms for the runner and its browser, with no gate', () => {
    expect(Object.keys(AGENT_BROWSER_TARGETS).sort()).toEqual(Object.keys(CHROME_TARGETS).sort());
    for (const target of [
      ...Object.values(AGENT_BROWSER_TARGETS),
      ...Object.values(CHROME_TARGETS),
    ])
      expect(target.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(AGENT_BROWSER_VERSION).toBe('0.41.2');
    expect(CHROME_FOR_TESTING_VERSION).toBe('158.0.8127.88');
  });

  test('a platform without a pinned build installs nothing and reports no browser', async () => {
    const root = makeTestTempDir('agent-browser-managed-');
    dirs.push(root);
    const runtime = createAgentBrowserManaged({
      root,
      platform: 'freebsd',
      arch: 'x64',
      fetchImpl: stubFetch(SCRIPT),
    });
    expect(await runtime.ensure()).toBeNull();
  });
});

function buildStoredZip(entries: ReadonlyArray<{ name: string; data?: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data ?? Buffer.alloc(0);
    const isDir = entry.name.endsWith('/');
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(((isDir ? 0o040755 : 0o100755) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    localParts.push(local, nameBuf, data);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function installChrome(sha256: string, fetchImpl: typeof fetch, platform = 'linux') {
  const root = makeTestTempDir('chrome-managed-');
  dirs.push(root);
  return {
    root,
    runtime: createChromeManaged({
      root,
      platform,
      arch: 'x64',
      baseUrl: 'https://downloads.example.test/chrome',
      targets: { 'linux-x64': { platform: 'linux64', sha256, binary: 'chrome' } },
      fetchImpl,
    }),
  };
}

describe('built-in chrome for testing install', () => {
  test('installs a pinned chrome archive, validates its version, and disables background update checks', async () => {
    const script = Buffer.from(
      `#!/bin/sh\necho "Google Chrome for Testing ${CHROME_FOR_TESTING_VERSION}"\n`,
    );
    const zip = buildStoredZip([{ name: 'chrome-linux64/chrome', data: script }]);
    const sha = createHash('sha256').update(zip).digest('hex');
    const { runtime, root } = installChrome(sha, stubFetch(zip));
    expect((await runtime.checkForUpdate({ force: true })).availableVersion).toBeNull();
    const installed = await runtime.ensure();
    expect(installed?.version).toBe(CHROME_FOR_TESTING_VERSION);
    expect(existsSync(installed?.binPath ?? join(root, 'missing'))).toBe(true);
    expect(existsSync(join(root, 'versions', CHROME_FOR_TESTING_VERSION, 'chrome.zip'))).toBe(
      false,
    );
  });

  test('rejects chrome archives with mismatched checksum, non-file binary, wrong version, or crashing binary', async () => {
    const validZip = buildStoredZip([
      {
        name: 'chrome-linux64/chrome',
        data: Buffer.from(
          `#!/bin/sh\necho "Google Chrome for Testing ${CHROME_FOR_TESTING_VERSION}"\n`,
        ),
      },
    ]);
    const mismatch = installChrome('0'.repeat(64), stubFetch(validZip));
    expect(await mismatch.runtime.ensure()).toBeNull();
    expect(mismatch.runtime.lastError()).toContain('chrome for testing download checksum mismatch');

    const dirArchive = buildStoredZip([{ name: 'chrome-linux64/chrome/' }]);
    const dirInstall = installChrome(
      createHash('sha256').update(dirArchive).digest('hex'),
      stubFetch(dirArchive),
    );
    expect(await dirInstall.runtime.ensure()).toBeNull();
    expect(dirInstall.runtime.lastError()).toContain(
      'chrome for testing archive holds no browser binary',
    );

    const wrongZip = buildStoredZip([
      {
        name: 'chrome-linux64/chrome',
        data: Buffer.from('#!/bin/sh\necho "Google Chrome for Testing 0.0.0"\n'),
      },
    ]);
    const wrongInstall = installChrome(
      createHash('sha256').update(wrongZip).digest('hex'),
      stubFetch(wrongZip),
    );
    expect(await wrongInstall.runtime.ensure()).toBeNull();
    expect(wrongInstall.runtime.lastError()).toContain(
      'chrome for testing does not report the pinned version',
    );

    const crashZip = buildStoredZip([
      { name: 'chrome-linux64/chrome', data: Buffer.from('#!/bin/sh\nexit 1\n') },
    ]);
    const crashInstall = installChrome(
      createHash('sha256').update(crashZip).digest('hex'),
      stubFetch(crashZip),
    );
    expect(await crashInstall.runtime.ensure()).toBeNull();
    expect(crashInstall.runtime.lastError()).toContain(
      'chrome for testing does not report the pinned version',
    );
  });

  test('returns null without fetching when no pinned chrome target exists for the platform', async () => {
    let fetches = 0;
    const { runtime } = installChrome(
      '0'.repeat(64),
      (async () => {
        fetches += 1;
        return new Response(null, { status: 500 });
      }) as typeof fetch,
      'freebsd',
    );
    expect(await runtime.ensure()).toBeNull();
    expect(fetches).toBe(0);
    expect(runtime.lastError()).toContain('has no pinned build');
  });
});
