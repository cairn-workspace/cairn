import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  AGENT_BROWSER_TARGETS,
  AGENT_BROWSER_VERSION,
  agentBrowserSupported,
  CHROME_FOR_TESTING_VERSION,
  CHROME_TARGETS,
  createAgentBrowserManaged,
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
    expect(agentBrowserSupported('darwin', 'arm64')).toBe(true);
    expect(agentBrowserSupported('linux', 'arm64')).toBe(false);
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
