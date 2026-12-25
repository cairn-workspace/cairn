import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(import.meta.dirname, 'nat-vps-install.sh');
const COMPOSE_NAT = join(REPO_ROOT, 'infra/compose/docker-compose.nat.yml');
const CADDYFILE_NAT = join(REPO_ROOT, 'infra/compose/Caddyfile.nat');
const DOCKERFILE_CADDY_CF = join(REPO_ROOT, 'infra/compose/Dockerfile.caddy-cf');

function parseEnvFile(path) {
  const map = new Map();
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `invalid env line: ${line}`);
    map.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return map;
}

function runInstaller(args, envOverrides = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CF_API_TOKEN: '', ...envOverrides },
    timeout: 15_000,
  });
}

test('nat-vps-install.sh passes bash -n and is executable', () => {
  const syntax = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const mode = statSync(SCRIPT).mode & 0o777;
  assert.equal(mode & 0o111, 0o111, `expected executable permissions, got ${mode.toString(8)}`);
});

for (const badPort of ['80', '443', '1023', '65536', 'abc', '0', '0080']) {
  test(`nat-vps-install.sh rejects invalid port ${badPort}`, (t) => {
    const dir = makeTestTempDir('nat-vps-port-');
    t.after(() => releaseTestTempDir(dir));
    const res = runInstaller([
      '--dry-run',
      '--mode',
      'http',
      '--host',
      '203.0.113.10',
      '--port',
      badPort,
      '--env-file',
      join(dir, '.env.nat'),
    ]);
    assert.notEqual(res.status, 0, `port ${badPort} should be rejected`);
    assert.match(res.stderr, /port/i);
  });
}

test('nat-vps-install.sh rejects invalid --mode', (t) => {
  const dir = makeTestTempDir('nat-vps-mode-');
  t.after(() => releaseTestTempDir(dir));
  const res = runInstaller([
    '--dry-run',
    '--mode',
    'https',
    '--host',
    'cairn.example.com',
    '--port',
    '24443',
    '--env-file',
    join(dir, '.env.nat'),
  ]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /invalid --mode/i);
});

test('nat-vps-install.sh --dry-run http writes 0600 env and prints URL and runner command', (t) => {
  const dir = makeTestTempDir('nat-vps-http-');
  t.after(() => releaseTestTempDir(dir));
  const envFile = join(dir, '.env.nat');
  const res = runInstaller([
    '--dry-run',
    '--mode',
    'http',
    '--host',
    '203.0.113.10',
    '--port',
    '20001',
    '--env-file',
    envFile,
  ]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const env = parseEnvFile(envFile);
  assert.equal(env.get('CAIRN_MODE'), 'http');
  assert.equal(env.get('CAIRN_PUBLIC_HOST'), '203.0.113.10');
  assert.equal(env.get('CAIRN_NAT_PORT'), '20001');
  assert.equal(env.get('CAIRN_WEB_ORIGIN'), 'http://203.0.113.10:20001');
  assert.match(env.get('CAIRN_TOKEN') ?? '', /^[0-9a-f]{64}$/);
  assert.ok((env.get('CAIRN_PASSWORD') ?? '').length >= 8);
  assert.match(res.stdout, /--profile http-direct up -d --build/);
  assert.match(res.stdout, /http:\/\/203\.0\.113\.10:20001\/app/);
  assert.match(res.stdout, /cairn-runner start --server "http:\/\/203\.0\.113\.10:20001"/);
  assert.doesNotMatch(res.stdout, new RegExp(env.get('CAIRN_TOKEN')));
  assert.doesNotMatch(res.stdout, new RegExp(env.get('CAIRN_PASSWORD')));

  const second = runInstaller([
    '--dry-run',
    '--mode',
    'http',
    '--host',
    '203.0.113.10',
    '--port',
    '20001',
    '--env-file',
    envFile,
  ]);
  assert.equal(second.status, 0, second.stderr + second.stdout);
  const envSecond = parseEnvFile(envFile);
  assert.equal(envSecond.get('CAIRN_TOKEN'), env.get('CAIRN_TOKEN'));
  assert.equal(envSecond.get('CAIRN_PASSWORD'), env.get('CAIRN_PASSWORD'));
});

test('nat-vps-install.sh --dry-run https-cf writes 0600 env and never echoes CF token', (t) => {
  const dir = makeTestTempDir('nat-vps-cf-');
  t.after(() => releaseTestTempDir(dir));
  const envFile = join(dir, '.env.nat');
  const token = 'dummy-test-tok';
  const res = runInstaller([
    '--dry-run',
    '--mode',
    'https-cf',
    '--host',
    'cairn.example.com',
    '--port',
    '24443',
    '--cf-token',
    token,
    '--env-file',
    envFile,
  ]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const env = parseEnvFile(envFile);
  assert.equal(env.get('CAIRN_MODE'), 'https-cf');
  assert.equal(env.get('CAIRN_DOMAIN'), 'cairn.example.com');
  assert.equal(env.get('CAIRN_NAT_PORT'), '24443');
  assert.equal(env.get('CAIRN_WEB_ORIGIN'), 'https://cairn.example.com:24443');
  assert.equal(env.get('CF_API_TOKEN'), token);
  assert.match(env.get('CAIRN_TOKEN') ?? '', /^[0-9a-f]{64}$/);
  assert.ok((env.get('CAIRN_PASSWORD') ?? '').length >= 8);
  assert.match(res.stdout, /--profile https-cf up -d --build/);
  assert.match(res.stdout, /https:\/\/cairn\.example\.com:24443\/app/);
  assert.match(res.stdout, /cairn-runner start --server "https:\/\/cairn\.example\.com:24443"/);
  assert.equal(res.stdout.includes(token), false, 'CF token leaked to stdout');
  assert.equal(res.stderr.includes(token), false, 'CF token leaked to stderr');
});

test('nat-vps-install.sh --no-start https-cf requires non-empty CF_API_TOKEN', (t) => {
  const dir = makeTestTempDir('nat-vps-notok-');
  t.after(() => releaseTestTempDir(dir));
  const res = runInstaller([
    '--no-start',
    '--mode',
    'https-cf',
    '--host',
    'cairn.example.com',
    '--port',
    '24443',
    '--env-file',
    join(dir, '.env.nat'),
  ]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /CF_API_TOKEN/);
});

test('NAT compose, Caddyfile, and Dockerfile never bind ports 80 or 443', () => {
  const compose = readFileSync(COMPOSE_NAT, 'utf8');
  const caddy = readFileSync(CADDYFILE_NAT, 'utf8');
  const dockerfile = readFileSync(DOCKERFILE_CADDY_CF, 'utf8');

  assert.match(compose, /profiles:\s*\["https-cf"\]/);
  assert.match(compose, /profiles:\s*\["http-direct"\]/);
  assert.match(compose, /stop_grace_period:\s*30s/);
  assert.match(compose, /http:\/\/127\.0\.0\.1:8787\/app/);
  assert.match(compose, /CAIRN_REQUIRE_TOKEN:\s*"1"/);
  assert.doesNotMatch(compose, /["']?(?:0\.0\.0\.0:)?(?:80|443):(?:80|443)(?:\/(?:tcp|udp))?["']?/);
  assert.doesNotMatch(compose, /:(?:80|443)(?:["'\s/]|$)/m);

  assert.match(caddy, /auto_https\s+disable_redirects/);
  assert.match(caddy, /\{\$CAIRN_NAT_PORT\}/);
  assert.match(caddy, /dns\s+cloudflare\s+\{env\.CF_API_TOKEN\}/);
  assert.match(caddy, /flush_interval\s+-1/);
  assert.doesNotMatch(caddy, /(?:^|[^0-9])(?:80|443)(?:[^0-9]|$)/m);

  assert.match(dockerfile, /FROM\s+caddy:2-builder-alpine/);
  assert.match(dockerfile, /github\.com\/caddy-dns\/cloudflare/);
  assert.match(dockerfile, /FROM\s+caddy:2-alpine/);
});
