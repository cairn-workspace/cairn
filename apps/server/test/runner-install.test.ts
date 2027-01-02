import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runnerInstallCommand } from '../src/machines/install-runner-script.js';
import { writeRunnerManifest } from '../src/machines/runner-package-build.js';
import { startupMessage } from '../src/system/startup-log.js';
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
    const upstreamCalls: string[] = [];
    const s = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: dir,
      runnerFeedFetch: async (url) => {
        upstreamCalls.push(String(url));
        return new Response('unexpected', { status: 500 });
      },
      runnerFeedUpstreamBase: 'https://feed.example.test/download/runner-artifacts',
    });
    servers.push(s);
    const res = await s.app.request(
      'http://cairn.example.test/runner-feed/download/runner-artifacts/runner-latest.json',
    );
    expect(res.status).toBe(503);
    expect(upstreamCalls).toEqual([]);
  });

  test('hydrates matching-protocol manifest and SHA-256-verified archive from upstream when local dir is missing, and serves subsequent reads from cache', async () => {
    const dir = makeTestTempDir('cairn-runner-packages-empty-');
    dirs.push(dir);
    const archiveBytes = Buffer.from('verified-runner-archive');
    const archiveSha = createHash('sha256').update(archiveBytes).digest('hex');
    const archiveName = 'cairn-runner-0.1.70-linux-x64.tar.gz';
    const upstreamManifest = {
      version: '0.1.70',
      tag: 'runner-artifacts',
      protocol: RUNNER_PROTOCOL_VERSION,
      files: {
        'linux-x64': {
          name: archiveName,
          size: archiveBytes.length,
          sha256: archiveSha,
        },
      },
    };
    const calls: string[] = [];
    const s = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: dir,
      runnerFeedUpstreamBase: 'https://feed.example.test/download/runner-artifacts',
      runnerFeedFetch: async (url) => {
        const target = String(url);
        calls.push(target);
        if (target.endsWith('/runner-latest.json')) {
          return new Response(JSON.stringify(upstreamManifest), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (target.endsWith(`/${archiveName}`)) {
          return new Response(archiveBytes, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    servers.push(s);
    const base = 'http://cairn.example.test/runner-feed/download/runner-artifacts';

    const manifestRes = await s.app.request(`${base}/runner-latest.json`);
    expect(manifestRes.status).toBe(200);
    expect(await manifestRes.json()).toEqual(upstreamManifest);
    const archiveRes = await s.app.request(`${base}/${archiveName}`);
    expect(archiveRes.status).toBe(200);
    expect(Buffer.from(await archiveRes.arrayBuffer())).toEqual(archiveBytes);
    expect(calls).toEqual([
      'https://feed.example.test/download/runner-artifacts/runner-latest.json',
      `https://feed.example.test/download/runner-artifacts/${archiveName}`,
    ]);

    expect((await s.app.request(`${base}/runner-latest.json`)).status).toBe(200);
    expect((await s.app.request(`${base}/${archiveName}`)).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test('refuses upstream manifest with mismatched protocol and upstream archive with bad sha256 without caching', async () => {
    const mismatchDir = makeTestTempDir('cairn-runner-packages-mismatch-');
    dirs.push(mismatchDir);
    const archiveName = 'cairn-runner-0.1.70-linux-x64.tar.gz';
    const goodBytes = Buffer.from('good-bytes');
    const goodSha = createHash('sha256').update(goodBytes).digest('hex');
    const base = 'http://cairn.example.test/runner-feed/download/runner-artifacts';

    const badProtocolServer = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: mismatchDir,
      runnerFeedUpstreamBase: 'https://feed.example.test/download/runner-artifacts',
      runnerFeedFetch: async () =>
        new Response(
          JSON.stringify({
            version: '0.1.70',
            protocol: RUNNER_PROTOCOL_VERSION - 1,
            files: { 'linux-x64': { name: archiveName, size: goodBytes.length, sha256: goodSha } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    servers.push(badProtocolServer);
    expect((await badProtocolServer.app.request(`${base}/runner-latest.json`)).status).toBe(503);
    expect(existsSync(join(mismatchDir, 'runner-latest.json'))).toBe(false);

    const corruptDir = makeTestTempDir('cairn-runner-packages-corrupt-');
    dirs.push(corruptDir);
    const corruptServer = bootServer({
      authToken: 'owner-token',
      runnerPackagesDir: corruptDir,
      runnerFeedUpstreamBase: 'https://feed.example.test/download/runner-artifacts',
      runnerFeedFetch: async (url) => {
        if (String(url).endsWith('/runner-latest.json')) {
          return new Response(
            JSON.stringify({
              version: '0.1.70',
              protocol: RUNNER_PROTOCOL_VERSION,
              files: {
                'linux-x64': { name: archiveName, size: goodBytes.length, sha256: goodSha },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(Buffer.from('corrupt-bytes'), { status: 200 });
      },
    });
    servers.push(corruptServer);
    expect((await corruptServer.app.request(`${base}/${archiveName}`)).status).toBe(503);
    expect(existsSync(join(corruptDir, archiveName))).toBe(false);
  });
});

function platformName(): string {
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  return `${process.platform}-${arch}`;
}

function runInstallScript(script: string) {
  const home = makeTestTempDir('cairn-install-script-');
  dirs.push(home);
  const fakeBin = join(home, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  const name = `cairn-runner-0.1.9-${platformName()}.tar.gz`;
  writeFileSync(
    join(fakeBin, 'curl'),
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    */runner-latest.json)
      printf '%s\\n' '{"files":{"${platformName()}":{"name":"${name}"}}}'
      exit 0
      ;;
  esac
done
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(fakeBin, 'tar'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const scriptPath = join(home, 'install-runner.sh');
  writeFileSync(scriptPath, script);
  const result = spawnSync('/bin/sh', [scriptPath], {
    env: { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
    encoding: 'utf8',
  });
  return { home, result };
}

describe('install-runner.sh wrapper name and legacy migration', () => {
  test('fresh install writes only ~/.local/bin/cairn-runner and names it in the PATH hint', async () => {
    const s = serverWith(packagesDir());
    const script = await (
      await s.app.request('http://cairn.example.test/install-runner.sh')
    ).text();
    const { home, result } = runInstallScript(script);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('cairn-runner command');
    expect(existsSync(join(home, '.local', 'bin', 'cairn'))).toBe(false);
    const wrapper = readFileSync(join(home, '.local', 'bin', 'cairn-runner'), 'utf8');
    expect(wrapper).toContain('CAIRN_UPDATE_FEED_URL=http://cairn.example.test/runner-feed');
    expect(wrapper).toContain('exec node "$HOME/.cairn-runner/dist/cli.mjs" "$@"');
  });

  test('migrates our legacy ~/.local/bin/cairn wrapper to cairn-runner preserving its feed URL', async () => {
    const s = serverWith(packagesDir());
    const script = await (
      await s.app.request('http://cairn.example.test/install-runner.sh')
    ).text();
    const home = makeTestTempDir('cairn-legacy-install-');
    dirs.push(home);
    const dir = join(home, '.local', 'bin');
    mkdirSync(dir, { recursive: true });
    const legacy =
      '#!/bin/sh\nCAIRN_UPDATE_FEED_URL=https://legacy.example.test/feed\nexport CAIRN_UPDATE_FEED_URL\nexec node "$HOME/.cairn-runner/dist/cli.mjs" "$@"\n';
    writeFileSync(join(dir, 'cairn'), legacy);
    chmodSync(join(dir, 'cairn'), 0o755);
    const fakeBin = join(home, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    const name = `cairn-runner-0.1.9-${platformName()}.tar.gz`;
    writeFileSync(
      join(fakeBin, 'curl'),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    */runner-latest.json)
      printf '%s\\n' '{"files":{"${platformName()}":{"name":"${name}"}}}'
      exit 0
      ;;
  esac
done
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(join(fakeBin, 'tar'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const scriptPath = join(home, 'install-runner.sh');
    writeFileSync(scriptPath, script);
    const result = spawnSync('/bin/sh', [scriptPath], {
      env: { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(dir, 'cairn'))).toBe(false);
    expect(readFileSync(join(dir, 'cairn-runner'), 'utf8')).toBe(legacy);
  });

  test('leaves a foreign ~/.local/bin/cairn alone and still installs cairn-runner', async () => {
    const s = serverWith(packagesDir());
    const script = await (
      await s.app.request('http://cairn.example.test/install-runner.sh')
    ).text();
    const home = makeTestTempDir('cairn-foreign-install-');
    dirs.push(home);
    const dir = join(home, '.local', 'bin');
    mkdirSync(dir, { recursive: true });
    const foreign = '#!/bin/sh\nexec node /app/dist/index.mjs "$@"\n';
    writeFileSync(join(dir, 'cairn'), foreign);
    const fakeBin = join(home, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    const name = `cairn-runner-0.1.9-${platformName()}.tar.gz`;
    writeFileSync(
      join(fakeBin, 'curl'),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    */runner-latest.json)
      printf '%s\\n' '{"files":{"${platformName()}":{"name":"${name}"}}}'
      exit 0
      ;;
  esac
done
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(join(fakeBin, 'tar'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const scriptPath = join(home, 'install-runner.sh');
    writeFileSync(scriptPath, script);
    const result = spawnSync('/bin/sh', [scriptPath], {
      env: { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(dir, 'cairn'), 'utf8')).toBe(foreign);
    expect(readFileSync(join(dir, 'cairn-runner'), 'utf8')).toContain(
      'exec node "$HOME/.cairn-runner/dist/cli.mjs" "$@"',
    );
  });
});
