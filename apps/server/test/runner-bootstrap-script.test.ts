import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  buildRunnerBootstrapScript,
  ensureNodeScript,
  shellQuote,
} from '../src/machines/runner-bootstrap-script.js';

const MARKER = 'CAIRN_BOOTSTRAP ';

function script() {
  return buildRunnerBootstrapScript({
    serverUrl: 'https://server.tail.test',
    enrollId: 'enroll-1',
    pollSecret: 'poll-secret',
    peerName: 'linux-box',
  });
}

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function preparedHome(): { home: string; bin: string } {
  const home = makeTestTempDir('bootstrap-home-');
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const cairn = join(home, '.cairn');
  mkdirSync(join(cairn, 'versions', '0.1.991', 'dist'), { recursive: true });
  writeFileSync(join(cairn, 'versions', '0.1.991', 'dist', 'cli.mjs'), '');
  writeFileSync(join(cairn, 'versions', '0.1.991', '.complete'), '');
  writeFileSync(
    join(cairn, 'machine.json'),
    JSON.stringify({ machineId: 'machine-1', token: 'token-1' }),
  );
  const latest = join(home, 'runner-latest.json');
  writeFileSync(
    latest,
    JSON.stringify({
      version: '0.1.991',
      files: {
        'linux-x64': { name: 'cairn-runner-linux-x64.tar.gz' },
        'darwin-arm64': { name: 'cairn-runner-darwin-arm64.tar.gz' },
        'darwin-x64': { name: 'cairn-runner-darwin-x64.tar.gz' },
      },
    }),
  );
  const archive = join(home, 'runner.tar.gz');
  writeFileSync(archive, 'archive');
  executable(
    join(bin, 'node'),
    `case "$1" in
  */cli.mjs) sleep 30; exit 0 ;;
esac
exec ${JSON.stringify(process.execPath)} "$@"`,
  );
  executable(
    join(bin, 'curl'),
    `out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */runner-latest.json) cat ${shellQuote(latest)} ;;
esac
if [ -n "$out" ]; then cat ${shellQuote(archive)} > "$out"; fi`,
  );
  executable(
    join(bin, 'tar'),
    `dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$dir" ] || exit 1
mkdir -p "$dir/dist"
: > "$dir/dist/cli.mjs"`,
  );
  executable(join(bin, 'uname'), 'if [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi');
  executable(join(bin, 'launchctl'), 'exit 0');
  executable(join(bin, 'systemctl'), 'exit 0');
  return { home, bin };
}

describe('runner bootstrap script', () => {
  test('is valid POSIX shell', () => {
    const result = spawnSync('sh', ['-n'], { input: script(), encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  test('every progress line reaches the server with the bootstrap marker', () => {
    const { home, bin } = preparedHome();
    const result = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const eventLines = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('{"step"'));
    expect(eventLines.length).toBeGreaterThanOrEqual(3);
    const unmarked = eventLines.filter((line) => !line.startsWith(MARKER));
    expect(unmarked).toEqual([]);
    const parsed = eventLines.map(
      (line) => JSON.parse(line.slice(MARKER.length)) as { step?: string },
    );
    expect(parsed.map((event) => event.step)).toEqual(
      expect.arrayContaining(['installed', 'enrolled', 'starting']),
    );
  });

  test('enables lingering before the user unit so it survives the install session', () => {
    const source = script();
    const linger = source.indexOf('loginctl enable-linger');
    const enable = source.indexOf('systemctl --user enable --now');
    expect(linger).toBeGreaterThan(-1);
    expect(enable).toBeGreaterThan(linger);
  });

  test('the detached fallback does not block the bootstrap', () => {
    const { home, bin } = preparedHome();
    executable(join(bin, 'systemctl'), 'exit 1');
    const result = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      timeout: 10_000,
    });
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('{"step":"starting","service":"detached"}');
  });

  test('installs a versioned release and reuses an existing enrollment', () => {
    const source = script();
    expect(source).toContain('$root/versions/$version');
    expect(source).toContain('$version_dir/.complete');
    expect(source).toContain('machine.json');
    expect(source).toContain('/api/machine/enroll/poll');
    expect(source).toContain('systemd');
    expect(source).toContain('launchctl');
  });

  test('systemd unit uses KillMode=mixed and TimeoutStopSec=600 so runner restarts drain OAR workers', () => {
    const source = script();
    expect(source).toContain('KillMode=mixed');
    expect(source).toContain('TimeoutStopSec=600');
  });

  test('never asks for or embeds a Tailscale auth key', () => {
    const source = script();
    expect(source).not.toMatch(/tailscale up|--authkey|auth key|tailscale set --ssh/i);
  });

  test('shell quoting keeps punctuation and quotes inside one argument', () => {
    expect(shellQuote(`runner's name`)).toBe(`'runner'"'"'s name'`);
  });

  test('reads the manifest and the package from the server it enrolls with, never from GitHub', () => {
    const source = script();
    expect(source).not.toContain('github.com');

    const { home, bin } = preparedHome();
    const callsLog = join(home, 'curl-calls.log');
    executable(
      join(bin, 'curl'),
      `out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> ${shellQuote(callsLog)}
case "$url" in
  */runner-latest.json) cat ${shellQuote(join(home, 'runner-latest.json'))} ;;
esac
if [ -n "$out" ]; then cat ${shellQuote(join(home, 'runner.tar.gz'))} > "$out"; fi`,
    );
    rmSync(join(home, '.cairn', 'versions', '0.1.991'), { recursive: true, force: true });

    const result = spawnSync('sh', ['-s'], {
      input: source,
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const urls = readFileSync(callsLog, 'utf8').trim().split('\n');
    expect(urls[0]).toBe(
      'https://server.tail.test/runner-feed/download/runner-artifacts/runner-latest.json',
    );
    expect(urls.find((url) => url.endsWith('.tar.gz'))).toBe(
      'https://server.tail.test/runner-feed/download/runner-artifacts/cairn-runner-linux-x64.tar.gz',
    );
    const wrapper = readFileSync(join(home, '.cairn', 'current', 'start-bootstrap.sh'), 'utf8');
    expect(wrapper).toContain("CAIRN_UPDATE_FEED_URL='https://server.tail.test/runner-feed'");
  });

  test('enrolls a fresh machine via /api/machine/enroll/poll and rejects unauthorized responses', () => {
    const { home, bin } = preparedHome();
    rmSync(join(home, '.cairn', 'machine.json'));
    const enrollReply = join(home, 'enroll.json');
    writeFileSync(
      enrollReply,
      JSON.stringify({
        status: 'authorized',
        machine: { machineId: 'm-fresh', token: 'tok-fresh' },
      }),
    );
    executable(
      join(bin, 'curl'),
      `url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -H|--data-binary|-o) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */runner-latest.json) cat ${shellQuote(join(home, 'runner-latest.json'))} ;;
  */api/machine/enroll/poll) cat ${shellQuote(enrollReply)} ;;
esac`,
    );
    executable(join(bin, 'loginctl'), 'exit 1');
    const ok = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(home, '.cairn', 'machine.json'), 'utf8'))).toEqual({
      machineId: 'm-fresh',
      token: 'tok-fresh',
    });

    rmSync(join(home, '.cairn', 'machine.json'));
    writeFileSync(enrollReply, JSON.stringify({ status: 'pending' }));
    const rejected = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toContain('{"error":"enrollment-expired"}');
  });

  test('falls back to detached when systemctl enable fails after daemon-reload succeeds', () => {
    const { home, bin } = preparedHome();
    executable(join(bin, 'systemctl'), 'if [ "$2" = "daemon-reload" ]; then exit 0; fi\nexit 1');
    const result = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      timeout: 10_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('{"step":"starting","service":"detached"}');
  });

  test('preserves error guards, launchd plist flags, and platform service predicates', () => {
    const nodeFn = ensureNodeScript();
    expect(nodeFn).toContain('if command -v node >/dev/null 2>&1 && node -e');
    expect(nodeFn).toContain('mkdir -p "$runtime" || return 1');
    expect(nodeFn).toContain("SHASUMS256.txt') || return 1");
    expect(nodeFn).toContain('[ -n "$line" ] || return 1');
    expect(nodeFn).toContain('-o "$archive" || return 1');
    expect(nodeFn).toContain(
      'tar -xzf "$archive" -C "$runtime" || { rm -f "$archive"; return 1; }',
    );
    expect(nodeFn).toContain(`ln -sfn "\${file%.tar.gz}" "$runtime/current" || return 1`);

    const source = script();
    expect(source).toContain('<key>RunAtLoad</key><true/>');
    expect(source).toContain('<key>KeepAlive</key><true/>');
    expect(source).toContain('/api/machine/enroll/poll) || fail network-unreachable');
    expect(source).toContain('[ "$state" = authorized ] || fail enrollment-expired');
    expect(source).toContain('if [ "$os" = Linux ] && command -v systemctl >/dev/null 2>&1; then');
    expect(source).toContain(
      `if [ -z "\${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then`,
    );
    expect(source).toContain('loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true');
    expect(source).toContain(
      'elif [ "$os" = Darwin ] && command -v launchctl >/dev/null 2>&1; then',
    );
  });

  test('embeds AssociatedBundleIdentifiers matching apps/nsh/nsh.json in the launchd plist', () => {
    const nsh = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../../nsh/nsh.json'), 'utf8'),
    ) as { id: string };
    const source = script();
    expect(source).toContain(
      `<key>AssociatedBundleIdentifiers</key><array><string>${nsh.id}</string></array>`,
    );
  });

  test('on macOS, expands and XML-escapes HOME in launchd plist, boots out before bootstrap, and exports standard CLI paths in start-bootstrap.sh', () => {
    const base = makeTestTempDir('bootstrap-darwin-');
    const home = join(base, 'u&1');
    const bin = join(base, 'bin');
    mkdirSync(bin, { recursive: true });
    const cairn = join(home, '.cairn');
    mkdirSync(join(cairn, 'versions', '0.1.991', 'dist'), { recursive: true });
    writeFileSync(join(cairn, 'versions', '0.1.991', 'dist', 'cli.mjs'), '');
    writeFileSync(join(cairn, 'versions', '0.1.991', '.complete'), '');
    writeFileSync(
      join(cairn, 'machine.json'),
      JSON.stringify({ machineId: 'machine-1', token: 'token-1' }),
    );
    const latest = join(base, 'runner-latest.json');
    writeFileSync(
      latest,
      JSON.stringify({
        version: '0.1.991',
        files: {
          'darwin-arm64': { name: 'cairn-runner-darwin-arm64.tar.gz' },
          'darwin-x64': { name: 'cairn-runner-darwin-x64.tar.gz' },
        },
      }),
    );
    const launchctlLog = join(base, 'launchctl.log');
    executable(join(bin, 'uname'), 'if [ "$1" = "-m" ]; then echo arm64; else echo Darwin; fi');
    executable(join(bin, 'id'), 'if [ "$1" = "-u" ]; then echo 501; else echo tester; fi');
    executable(join(bin, 'launchctl'), `printf '%s\\n' "$*" >> ${shellQuote(launchctlLog)}`);
    executable(
      join(bin, 'node'),
      `case "$1" in
  */cli.mjs) sleep 30; exit 0 ;;
esac
exec ${JSON.stringify(process.execPath)} "$@"`,
    );
    executable(
      join(bin, 'curl'),
      `while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  */runner-latest.json) cat ${shellQuote(latest)} ;;
esac`,
    );
    const result = spawnSync('sh', ['-s'], {
      input: script(),
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('{"step":"starting","service":"launchd"}');

    const plistPath = join(home, 'Library', 'LaunchAgents', 'com.cairn.runner.plist');
    const plist = readFileSync(plistPath, 'utf8');
    const escapedLog = `${home.replaceAll('&', '&amp;')}/.cairn/daemon.log`;
    expect(plist).not.toContain('<string>$HOME/.cairn/daemon.log</string>');
    expect(plist).toContain(`<key>StandardOutPath</key><string>${escapedLog}</string>`);
    expect(plist).toContain(`<key>StandardErrorPath</key><string>${escapedLog}</string>`);

    const launchctlCalls = readFileSync(launchctlLog, 'utf8').trim().split('\n');
    expect(launchctlCalls[0]).toBe('bootout gui/501/com.cairn.runner');
    expect(launchctlCalls[1]).toBe(`bootstrap gui/501 ${plistPath}`);

    const wrapper = readFileSync(join(cairn, 'current', 'start-bootstrap.sh'), 'utf8');
    expect(wrapper).toContain(
      'PATH="$HOME/.cairn/runtime/current/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    );
    expect(wrapper).toContain('export PATH');
  });
});
