import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createEnrollment } from '../src/machines/machine-enrollment.js';
import { buildRunnerBootstrapScript, shellQuote } from '../src/machines/runner-bootstrap-script.js';
import { writeRunnerManifest } from '../src/machines/runner-package-build.js';
import { bootServer, type TestServer } from './helpers.js';

const dirs: string[] = [];
const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('Runner onboarding fixes (#9470)', () => {
  test('release-manifest.mjs writes protocol: RUNNER_PROTOCOL_VERSION in runner-latest.json', () => {
    const dir = tempDir('cairn-release-manifest-');
    writeFileSync(join(dir, 'cairn-runner-0.2.0-linux-x64.tar.gz'), 'runner-tarball');
    const scriptPath = fileURLToPath(
      new URL('../../../scripts/ops/release/release-manifest.mjs', import.meta.url),
    );
    const res = spawnSync(
      process.execPath,
      [scriptPath, '0.2.0', dir, '--runner-only', '--tag', 'runner-artifacts'],
      { encoding: 'utf8' },
    );
    expect(res.status).toBe(0);
    const manifest = JSON.parse(readFileSync(join(dir, 'runner-latest.json'), 'utf8')) as {
      version: string;
      protocol?: number;
      files: Record<string, { name: string; sha256: string }>;
    };
    expect(manifest.protocol).toBe(RUNNER_PROTOCOL_VERSION);
    expect(manifest.files['linux-x64']?.name).toBe('cairn-runner-0.2.0-linux-x64.tar.gz');
  });

  test('/runner-feed hydrates and SHA-256-verifies upstream artifacts when local dir is missing, rejects protocol mismatch and corrupt hash', async () => {
    const archiveBytes = 'verified-runner-archive-bytes';
    const archiveName = 'cairn-runner-0.2.1-linux-x64.tar.gz';
    const goodManifest = {
      version: '0.2.1',
      protocol: RUNNER_PROTOCOL_VERSION,
      files: {
        'linux-x64': {
          name: archiveName,
          size: Buffer.byteLength(archiveBytes),
          sha256: sha256(archiveBytes),
        },
      },
    };

    const emptyDir = tempDir('cairn-hydrate-empty-');
    const upstreamBase = 'https://upstream.cairn.test/releases';
    const s = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: emptyDir,
      runnerFeedUpstreamBase: upstreamBase,
      runnerFeedFetch: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url === `${upstreamBase}/download/runner-artifacts/runner-latest.json`) {
          return new Response(JSON.stringify(goodManifest), { status: 200 });
        }
        if (url === `${upstreamBase}/download/runner-artifacts/${archiveName}`) {
          return new Response(archiveBytes, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    servers.push(s);

    const installRes = await s.app.request('http://cairn.example.test/install-runner.sh');
    expect(installRes.status).toBe(200);
    expect(await installRes.text()).not.toContain('upstream.cairn.test');

    const base = 'http://cairn.example.test/runner-feed/download/runner-artifacts';
    const manifestRes = await s.app.request(`${base}/runner-latest.json`);
    expect(manifestRes.status).toBe(200);
    expect(((await manifestRes.json()) as { protocol: number }).protocol).toBe(
      RUNNER_PROTOCOL_VERSION,
    );

    const archiveRes = await s.app.request(`${base}/${archiveName}`);
    expect(archiveRes.status).toBe(200);
    expect(await archiveRes.text()).toBe(archiveBytes);
    expect(existsSync(join(emptyDir, archiveName))).toBe(true);

    const corruptDir = tempDir('cairn-hydrate-corrupt-');
    const sCorrupt = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: corruptDir,
      runnerFeedUpstreamBase: upstreamBase,
      runnerFeedFetch: async (input) => {
        const url = typeof input === 'string' ? input : String(input);
        if (url.endsWith('/runner-latest.json')) {
          return new Response(JSON.stringify(goodManifest), { status: 200 });
        }
        return new Response('tampered-bytes', { status: 200 });
      },
    });
    servers.push(sCorrupt);
    expect((await sCorrupt.app.request(`${base}/${archiveName}`)).status).toBe(503);
    expect(existsSync(join(corruptDir, archiveName))).toBe(false);

    const mismatchDir = tempDir('cairn-hydrate-mismatch-');
    const localManifest = writeRunnerManifest(mismatchDir, '0.1.0', []);
    writeFileSync(
      join(mismatchDir, 'runner-latest.json'),
      JSON.stringify({ ...localManifest, protocol: RUNNER_PROTOCOL_VERSION - 1 }),
    );
    const sLocalMismatch = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: mismatchDir,
      runnerFeedUpstreamBase: upstreamBase,
      runnerFeedFetch: async () => new Response(JSON.stringify(goodManifest), { status: 200 }),
    });
    servers.push(sLocalMismatch);
    expect((await sLocalMismatch.app.request(`${base}/runner-latest.json`)).status).toBe(503);
  });

  test('macOS bootstrap expands and XML-escapes HOME in plist, calls launchctl bootout before bootstrap, and exports CLI PATH', () => {
    const baseTmp = tempDir('cairn-macos-boot-');
    const home = join(baseTmp, "O'Neil & Co");
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    const cairn = join(home, '.cairn');
    mkdirSync(join(cairn, 'versions', '0.2.0', 'dist'), { recursive: true });
    writeFileSync(join(cairn, 'versions', '0.2.0', 'dist', 'cli.mjs'), '');
    writeFileSync(join(cairn, 'versions', '0.2.0', '.complete'), '');
    writeFileSync(
      join(cairn, 'machine.json'),
      JSON.stringify({ machineId: 'm-1', token: 'tok-1' }),
    );
    const latest = join(baseTmp, 'runner-latest.json');
    writeFileSync(
      latest,
      JSON.stringify({
        version: '0.2.0',
        files: { 'darwin-arm64': { name: 'cairn-runner-0.2.0-darwin-arm64.tar.gz' } },
      }),
    );
    const launchLog = join(baseTmp, 'launchctl.log');
    const exec = (name: string, body: string) => {
      const p = join(bin, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      chmodSync(p, 0o755);
    };
    exec('uname', 'if [ "$1" = "-s" ]; then echo Darwin; else echo arm64; fi');
    exec('node', `exec ${JSON.stringify(process.execPath)} "$@"`);
    exec('curl', `cat ${shellQuote(latest)}`);
    exec('launchctl', `printf '%s\\n' "$*" >> ${shellQuote(launchLog)}\nexit 0`);

    const script = buildRunnerBootstrapScript({
      serverUrl: 'https://server.tail.test',
      enrollId: 'enroll-1',
      pollSecret: 'secret-1',
      peerName: 'mac-mini',
    });
    const res = spawnSync('sh', ['-s'], {
      input: script,
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(res.status).toBe(0);

    const plist = readFileSync(
      join(home, 'Library', 'LaunchAgents', 'com.cairn.runner.plist'),
      'utf8',
    );
    expect(plist).not.toContain('$HOME');
    expect(plist).toContain('O&apos;Neil &amp; Co/.cairn/daemon.log');

    const launchCalls = readFileSync(launchLog, 'utf8').trim().split('\n');
    const bootoutIdx = launchCalls.findIndex((line) => line.startsWith('bootout '));
    const bootstrapIdx = launchCalls.findIndex((line) => line.startsWith('bootstrap '));
    expect(bootoutIdx).toBeGreaterThanOrEqual(0);
    expect(bootstrapIdx).toBeGreaterThan(bootoutIdx);

    const wrapper = readFileSync(join(cairn, 'current', 'start-bootstrap.sh'), 'utf8');
    expect(wrapper).toContain('export PATH');
    expect(wrapper).toContain('$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin');
  });

  test('POST /api/machine/enroll/confirm uses preferred pairing origin for remote enrollments and caller origin for local enrollments', async () => {
    const s = bootServer({
      authToken: 'owner-token',
      remote: {
        environmentId: 'env-test',
        listenHost: '127.0.0.1',
        listenPort: 4100,
        tailscaleServeStatus: async () =>
          JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: {
              'studio.tailnet.ts.net:443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:4100' } },
              },
            },
          }),
      },
    });
    servers.push(s);

    const remoteEnroll = createEnrollment(s.db, s.ctx.enrollments, {
      teamId: s.team.id,
      name: 'remote-mac',
      hostKey: 'host-remote-1',
      fromLocalHost: false,
    });
    const remoteRes = await s.app.request('http://127.0.0.1:4100/api/machine/enroll/confirm', {
      method: 'POST',
      headers: {
        authorization: 'Bearer owner-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ code: remoteEnroll.code }),
    });
    expect(remoteRes.status).toBe(200);
    const remoteBody = (await remoteRes.json()) as { machine: { serverUrl: string } };
    expect(remoteBody.machine.serverUrl).toBe('https://studio.tailnet.ts.net');

    const localEnroll = createEnrollment(s.db, s.ctx.enrollments, {
      teamId: s.team.id,
      name: 'local-mac',
      hostKey: 'host-local-1',
      fromLocalHost: true,
    });
    const localRes = await s.app.request('http://127.0.0.1:4100/api/machine/enroll/confirm', {
      method: 'POST',
      headers: {
        authorization: 'Bearer owner-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enrollId: localEnroll.enrollId }),
    });
    expect(localRes.status).toBe(200);
    const localBody = (await localRes.json()) as { machine: { serverUrl: string } };
    expect(localBody.machine.serverUrl).toBe('http://127.0.0.1:4100');
  });
});
