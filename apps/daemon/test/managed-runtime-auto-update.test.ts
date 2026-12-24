import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createAgentBrowserManaged } from '../src/backend/agent-browser-managed.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('managed provider & tool CLI auto-updates', () => {
  test('pinned agent-browser upgrades when existing managed install is older than shipped pin', async () => {
    const dir = tempDir('rt-ab-upgrade-');
    const root = join(dir, 'tools', 'agent-browser');
    const oldVersionDir = join(root, 'versions', '0.40.0');
    mkdirSync(join(oldVersionDir, 'bin'), { recursive: true });
    const oldBin = Buffer.from('#!/bin/sh\necho "agent-browser 0.40.0"\n');
    const oldPath = join(oldVersionDir, 'bin', 'agent-browser');
    writeFileSync(oldPath, oldBin, { mode: 0o755 });
    writeFileSync(
      join(oldVersionDir, '.install-complete'),
      JSON.stringify({
        version: '0.40.0',
        url: 'https://downloads.example.test/old',
        binRelPath: 'bin/agent-browser',
        binSha256: sha256(oldBin),
        args: [],
        installedAt: Date.now(),
      }),
    );
    writeFileSync(join(root, 'current.json'), JSON.stringify({ version: '0.40.0' }));

    const newBin = Buffer.from('#!/bin/sh\necho "agent-browser 0.41.2"\n');
    const runtime = createAgentBrowserManaged({
      root,
      platform: 'linux',
      arch: 'x64',
      baseUrl: 'https://downloads.example.test/v1',
      targets: {
        'linux-x64': {
          asset: 'agent-browser-linux-x64',
          sha256: sha256(newBin),
          binary: 'agent-browser',
        },
      },
      fetchImpl: async () => new Response(new Uint8Array(newBin)),
    });

    expect(runtime.current()?.version).toBe('0.40.0');
    const upgraded = await runtime.update();
    expect(upgraded?.version).toBe('0.41.2');
    expect(runtime.current()?.version).toBe('0.41.2');
  });
});
