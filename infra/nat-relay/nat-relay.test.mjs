import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/testing/test-tmpdir.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const INSTALL_SH = join(import.meta.dirname, 'install-nat-relay.sh');
const WINDOWS_PS1 = join(import.meta.dirname, 'connect-home-windows.ps1');
const RELAY_DOC = join(REPO_ROOT, 'docs/deploy/nat-vps-relay.md');
const NAT_VPS_DOC = join(REPO_ROOT, 'docs/deploy/nat-vps.md');
const DOCS_README = join(REPO_ROOT, 'docs/README.md');

function runInstaller(args) {
  return spawnSync('bash', [INSTALL_SH, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function extractTomlToken(toml) {
  const match = toml.match(/^auth\.token\s*=\s*"([^"]*)"$/m);
  return match ? match[1] : null;
}

test('install-nat-relay.sh passes bash -n and is executable', () => {
  const syntax = spawnSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const mode = statSync(INSTALL_SH).mode & 0o777;
  assert.equal(mode & 0o111, 0o111, `expected executable permissions, got ${mode.toString(8)}`);
});

for (const badPort of ['80', '443', '1023', '65536', 'abc', '0080']) {
  test(`install-nat-relay.sh rejects invalid --bind-port ${badPort}`, (t) => {
    const dir = makeTestTempDir('nat-relay-bind-');
    t.after(() => releaseTestTempDir(dir));
    const res = runInstaller([
      '--dry-run',
      '--bind-port',
      badPort,
      '--public-port',
      '20001',
      '--host',
      '203.0.113.10',
      '--config-path',
      join(dir, 'frps.toml'),
    ]);
    assert.notEqual(res.status, 0, `bind-port ${badPort} should be rejected`);
    assert.match(res.stderr, /port/i);
  });

  test(`install-nat-relay.sh rejects invalid --public-port ${badPort}`, (t) => {
    const dir = makeTestTempDir('nat-relay-pub-');
    t.after(() => releaseTestTempDir(dir));
    const res = runInstaller([
      '--dry-run',
      '--bind-port',
      '20000',
      '--public-port',
      badPort,
      '--host',
      '203.0.113.10',
      '--config-path',
      join(dir, 'frps.toml'),
    ]);
    assert.notEqual(res.status, 0, `public-port ${badPort} should be rejected`);
    assert.match(res.stderr, /port/i);
  });
}

test('install-nat-relay.sh rejects duplicate bind-port and public-port', (t) => {
  const dir = makeTestTempDir('nat-relay-dup-');
  t.after(() => releaseTestTempDir(dir));
  const res = runInstaller([
    '--dry-run',
    '--bind-port',
    '20000',
    '--public-port',
    '20000',
    '--host',
    '203.0.113.10',
    '--config-path',
    join(dir, 'frps.toml'),
  ]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /distinct/i);
});

test('install-nat-relay.sh rejects invalid host and frp version', (t) => {
  const dir = makeTestTempDir('nat-relay-args-');
  t.after(() => releaseTestTempDir(dir));
  const badHost = runInstaller([
    '--dry-run',
    '--bind-port',
    '20000',
    '--public-port',
    '20001',
    '--host',
    'https://203.0.113.10:20000',
    '--config-path',
    join(dir, 'frps.toml'),
  ]);
  assert.notEqual(badHost.status, 0);
  assert.match(badHost.stderr, /host/i);

  const badVersion = runInstaller([
    '--dry-run',
    '--bind-port',
    '20000',
    '--public-port',
    '20001',
    '--host',
    '203.0.113.10',
    '--frp-version',
    'latest/../../evil',
    '--config-path',
    join(dir, 'frps.toml'),
  ]);
  assert.notEqual(badVersion.status, 0);
  assert.match(badVersion.stderr, /frp-version/i);
});

test('install-nat-relay.sh --dry-run writes 0600 frps.toml, preserves token, and avoids 80/443', (t) => {
  const dir = makeTestTempDir('nat-relay-cfg-');
  t.after(() => releaseTestTempDir(dir));
  const configPath = join(dir, 'frps.toml');

  const first = runInstaller([
    '--dry-run',
    '--bind-port',
    '20000',
    '--public-port',
    '20001',
    '--host',
    '203.0.113.10',
    '--config-path',
    configPath,
  ]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.equal(statSync(configPath).mode & 0o777, 0o600);

  const toml = readFileSync(configPath, 'utf8');
  assert.match(toml, /^bindPort = 20000$/m);
  assert.match(toml, /^auth\.method = "token"$/m);
  assert.match(toml, /^transport\.tls\.force = true$/m);
  assert.match(toml, /^allowPorts = \[\{ single = 20001 \}\]$/m);
  assert.doesNotMatch(toml, /vhostHTTPPort|vhostHTTPSPort/i);
  assert.doesNotMatch(toml, /\b(?:80|443)\b/);

  const generatedToken = extractTomlToken(toml);
  assert.match(generatedToken ?? '', /^[0-9a-f]{64}$/);
  assert.equal(first.stdout.includes(generatedToken), false, 'generated token leaked to stdout');
  assert.equal(first.stderr.includes(generatedToken), false, 'generated token leaked to stderr');

  assert.match(first.stdout, /connect-home-windows\.ps1/);
  assert.match(first.stdout, /Test-NetConnection/);

  const second = runInstaller([
    '--dry-run',
    '--bind-port',
    '20000',
    '--public-port',
    '20001',
    '--host',
    '203.0.113.10',
    '--config-path',
    configPath,
  ]);
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  const tokenSecond = extractTomlToken(readFileSync(configPath, 'utf8'));
  assert.equal(tokenSecond, generatedToken, 'existing token should be preserved on re-run');
});

test('install-nat-relay.sh does not leak explicit --token to stdout or stderr', (t) => {
  const dir = makeTestTempDir('nat-relay-tok-');
  t.after(() => releaseTestTempDir(dir));
  const configPath = join(dir, 'frps.toml');
  const explicitToken = 'dummy-relay-tok-test';

  const res = runInstaller([
    '--dry-run',
    '--bind-port',
    '20000',
    '--public-port',
    '20001',
    '--host',
    '203.0.113.10',
    '--token',
    explicitToken,
    '--config-path',
    configPath,
  ]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(extractTomlToken(readFileSync(configPath, 'utf8')), explicitToken);
  assert.equal(res.stdout.includes(explicitToken), false, 'explicit token leaked to stdout');
  assert.equal(res.stderr.includes(explicitToken), false, 'explicit token leaked to stderr');
});

test('connect-home-windows.ps1 enforces TLS, loopback 8787, high ports, and no hardcoded tokens', () => {
  const ps1 = readFileSync(WINDOWS_PS1, 'utf8');
  assert.match(ps1, /transport\.tls\.enable = true/);
  assert.match(ps1, /localIP = [`\\]?"127\.0\.0\.1[`\\]?"/);
  assert.match(ps1, /\[int\]\$LocalPort\s*=\s*8787/);
  assert.match(ps1, /\[switch\]\$DryRun/);
  assert.match(ps1, /\[switch\]\$InstallTask/);
  assert.match(ps1, /CairnFrpcRelay/);
  assert.match(ps1, /\$Port -eq 80 -or \$Port -eq 443/);
  assert.match(ps1, /\$Port -lt 1024 -or \$Port -gt 65535/);
  assert.match(ps1, /\$BindPort -eq \$PublicPort/);
  assert.doesNotMatch(ps1, /auth\.token\s*=\s*[`\\]?"(?!\$ResolvedToken)[^"`]+[`\\]?"/);
  assert.doesNotMatch(ps1, /(?:remotePort|localPort)\s*=\s*(?:80|443)\b/);
});

test('docs/deploy/nat-vps-relay.md exists, is indexed, and avoids 80/443 binding claims', () => {
  assert.equal(existsSync(RELAY_DOC), true, 'docs/deploy/nat-vps-relay.md must exist');
  const doc = readFileSync(RELAY_DOC, 'utf8');
  const readme = readFileSync(DOCS_README, 'utf8');
  const natVpsDoc = readFileSync(NAT_VPS_DOC, 'utf8');

  assert.match(readme, /deploy\/nat-vps-relay\.md/);
  assert.match(natVpsDoc, /nat-vps-relay\.md/);
  assert.match(doc, /allowPorts = \[\{ single = <public-port> \}\]/);
  assert.match(doc, /CAIRN_REQUIRE_TOKEN=1/);
  assert.match(doc, /ssh -N -R/);
  assert.match(doc, /Test-NetConnection/);
  assert.doesNotMatch(
    doc,
    /(?:bindPort|remotePort|vhostHTTPPort|vhostHTTPSPort)\s*=\s*(?:80|443)\b/,
  );
  assert.doesNotMatch(doc, /github\.com\/xiechimon\/cairn/);
});
