import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { cleanupTestTempDirs, makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  buildRunnerBootstrapScript,
  ensureNodeScript,
} from '../src/machines/runner-bootstrap-script.js';

const NODE_FILE = 'node-v22.20.0-linux-x64.tar.gz';
const NODE_DIR = 'node-v22.20.0-linux-x64';

function temp(prefix: string): string {
  return makeTestTempDir(prefix);
}

afterAll(() => {
  cleanupTestTempDirs();
});

function fakeNode(dir: string, version: string, supportsRequired: boolean): void {
  const bin = join(dir, 'node');
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "-v" ]; then echo ${version}; exit 0; fi
if [ "$1" = "-e" ]; then exit ${supportsRequired ? 0 : 1}; fi
echo ${version}
`,
    { mode: 0o755 },
  );
  chmodSync(bin, 0o755);
}

function tarball(root: string): string {
  const stage = join(root, 'stage');
  const binDir = join(stage, NODE_DIR, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, 'node'),
    '#!/bin/sh\nif [ "$1" = "-v" ]; then echo v22.20.0; exit 0; fi\nexit 0\n',
    { mode: 0o755 },
  );
  const archive = join(root, 'node.tar.gz');
  const result = spawnSync('tar', ['-czf', archive, '-C', stage, NODE_DIR], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  return archive;
}

interface FakeCurl {
  dir: string;
  marker: string;
}

function fakeCurl(root: string, sums: string, archive: string | null): FakeCurl {
  const dir = join(root, 'bin');
  mkdirSync(dir, { recursive: true });
  const marker = join(root, 'curl-called');
  const script = `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${marker}'
if [ -z "$out" ]; then
  printf '%s\\n' '${sums.replaceAll("'", `'"'"'`)}'
  exit 0
fi
if [ -n '${archive ?? ''}' ]; then cp '${archive ?? ''}' "$out"; exit 0; fi
exit 22
`;
  writeFileSync(join(dir, 'curl'), script, { mode: 0o755 });
  chmodSync(join(dir, 'curl'), 0o755);
  return { dir, marker };
}

function runEnsure(root: string, path: string) {
  return spawnSync(
    'sh',
    [
      '-c',
      `set -e\n${ensureNodeScript()}\nensure_node\necho "RESOLVED=$(command -v node)"\nnode -v`,
    ],
    {
      env: { HOME: root, PATH: path, platform: 'linux-x64' },
      encoding: 'utf8',
    },
  );
}

describe('bootstrap node runtime', () => {
  test('downloads a private Node when the target has none', () => {
    const root = temp('cairn-node-none-');
    const archive = tarball(root);
    const sum = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const curl = fakeCurl(
      root,
      `${sum}  ${NODE_FILE}\n${sum}  node-v22.20.0-darwin-arm64.tar.gz`,
      archive,
    );
    const result = runEnsure(root, `${curl.dir}:/usr/bin:/bin`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(join(root, '.cairn/runtime/current/bin/node'));
    expect(result.stdout).toContain('v22.20.0');
    expect(existsSync(join(root, '.cairn/runtime/current/bin/node'))).toBe(true);
  });

  test('reuses an existing Node 22.19 or newer without downloading', () => {
    const root = temp('cairn-node-present-');
    const curl = fakeCurl(root, '', null);
    fakeNode(curl.dir, 'v22.21.0', true);
    const result = runEnsure(root, `${curl.dir}:/usr/bin:/bin`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`RESOLVED=${join(curl.dir, 'node')}`);
    expect(existsSync(curl.marker)).toBe(false);
  });

  test('replaces a Node older than 22.19 with the downloaded runtime', () => {
    const root = temp('cairn-node-old-');
    const archive = tarball(root);
    const sum = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const curl = fakeCurl(root, `${sum}  ${NODE_FILE}`, archive);
    fakeNode(curl.dir, 'v18.20.4', false);
    const result = runEnsure(root, `${curl.dir}:/usr/bin:/bin`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(join(root, '.cairn/runtime/current/bin/node'));
  });

  test('a checksum mismatch leaves no active runtime', () => {
    const root = temp('cairn-node-bad-sum-');
    const archive = tarball(root);
    const curl = fakeCurl(root, `${'0'.repeat(64)}  ${NODE_FILE}`, archive);
    const result = runEnsure(root, `${curl.dir}:/usr/bin:/bin`);
    expect(result.status).not.toBe(0);
    expect(existsSync(join(root, '.cairn/runtime/current'))).toBe(false);
  });

  test('the installed runner service uses the private runtime on PATH', () => {
    const source = buildRunnerBootstrapScript({
      serverUrl: 'http://server.test:8787',
      enrollId: 'enroll-1',
      pollSecret: 'poll',
      peerName: 'linux-box',
    });
    expect(source).toContain('ensure_node || fail no-node');
    expect(source).toContain(
      'PATH="$HOME/.cairn/runtime/current/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    );
    expect(source).toContain('export PATH');
  });
});
