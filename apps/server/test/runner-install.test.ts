import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runnerInstallCommand } from '../src/services/machines/install-runner-script.js';
import { writeRunnerManifest } from '../src/services/machines/runner-package-build.js';
import { startupMessage } from '../src/startup-log.js';
import { bootServer, type TestServer } from './helpers.js';

const dirs: string[] = [];
const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function packagesDir(): string {
  const dir = makeTestTempDir('cairn-runner-packages-');
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  writeFileSync(join(dir, 'cairn-runner-0.1.9-linux-x64.tar.gz'), 'archive-bytes');
  return dir;
}

function serverWith(dir: string): TestServer {
  const s = bootServer({ authToken: 'owner-token', runnerPackagesDir: dir });
  servers.push(s);
  return s;
}

describe('a computer added with the documented command gets a runner this server accepts', () => {
  test('the install command and the startup line point at the server, not GitHub', () => {
    expect(runnerInstallCommand('https://cairn.example.test')).toBe(
      'curl -fsSL https://cairn.example.test/install-runner.sh | sh',
    );
    expect(startupMessage({ host: '127.0.0.1', port: 8787 })).toContain(
      'curl -fsSL http://127.0.0.1:8787/install-runner.sh | sh',
    );
  });

  test('GET /install-runner.sh is public and installs from this server with self-update pointed back at it', async () => {
    const s = serverWith(packagesDir());
    const res = await s.app.request('http://cairn.example.test/install-runner.sh');
    expect(res.status).toBe(200);
    const script = await res.text();
    expect(script).toContain('http://cairn.example.test/runner-feed/download/runner-artifacts');
    expect(script).toContain('CAIRN_UPDATE_FEED_URL');
    expect(script).not.toContain('github');
  });

  test('the served manifest carries the protocol this server requires, and its archives download', async () => {
    const dir = packagesDir();
    writeRunnerManifest(dir, '0.1.9', ['linux-x64']);
    const s = serverWith(dir);
    const base = 'http://cairn.example.test/runner-feed/download/runner-artifacts';

    const manifest = (await (await s.app.request(`${base}/runner-latest.json`)).json()) as {
      version: string;
      protocol: number;
      files: Record<string, { name: string }>;
    };
    expect(manifest.protocol).toBe(RUNNER_PROTOCOL_VERSION);
    const name = manifest.files['linux-x64']?.name ?? '';
    const archive = await s.app.request(`${base}/${name}`);
    expect(archive.status).toBe(200);
    expect(await archive.text()).toBe('archive-bytes');
    expect((await s.app.request(`${base}/../../secret.tar.gz`)).status).toBe(404);
    expect((await s.app.request(`${base}/cairn-runner-0.1.9-win-x64.tar.gz`)).status).toBe(404);
  });

  test('packages built for another runner protocol are refused, not served', async () => {
    const dir = packagesDir();
    const manifest = writeRunnerManifest(dir, '0.1.9', ['linux-x64']);
    writeFileSync(
      join(dir, 'runner-latest.json'),
      JSON.stringify({ ...manifest, protocol: RUNNER_PROTOCOL_VERSION - 1 }),
    );
    const s = serverWith(dir);
    const res = await s.app.request(
      'http://cairn.example.test/runner-feed/download/runner-artifacts/runner-latest.json',
    );
    expect(res.status).toBe(503);
  });
});
