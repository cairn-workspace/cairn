import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  probeAntigravityLocalPlan,
  probeAntigravityLocalPlanStatus,
} from '../src/harnesses/credentials.js';
import { probeSafeEnv } from '../src/harnesses/probe-env.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('antigravity background probe decoupling', () => {
  test('probeSafeEnv injects NO_BROWSER=1 and BROWSER=false for antigravity probes', () => {
    const env = probeSafeEnv('antigravity', { HOME: '/tmp/isolated-home', PATH: '/usr/bin' });
    expect(env.NO_BROWSER).toBe('1');
    expect(env.BROWSER).toBe('false');

    const overridden = probeSafeEnv('antigravity', { NO_BROWSER: '0', BROWSER: '/usr/bin/open' });
    expect(overridden.NO_BROWSER).toBe('0');
    expect(overridden.BROWSER).toBe('/usr/bin/open');
  });

  test('short-circuits to signed-out with zero subprocess spawn when local credentials are missing', async () => {
    const root = makeTempDir('cairn-agy-no-creds-');
    const spawnedMarker = join(root, 'spawned.txt');
    const scriptPath = join(root, 'fake-agy.mjs');
    writeFileSync(
      scriptPath,
      [
        `#!${process.execPath}`,
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(spawnedMarker)}, 'spawned', 'utf8');`,
        'process.exit(0);',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );

    const env = { HOME: root, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
    const status = await probeAntigravityLocalPlanStatus(scriptPath, env, { timeoutMs: 2_000 });
    expect(status).toEqual({ kind: 'signed-out' });
    expect(existsSync(spawnedMarker)).toBe(false);

    const plan = await probeAntigravityLocalPlan(scriptPath, env, { timeoutMs: 2_000 });
    expect(plan).toBeUndefined();
    expect(existsSync(spawnedMarker)).toBe(false);
  });

  test('injects browser-suppression env and classifies auth rejection from ACP authenticate error', async () => {
    const root = makeTempDir('cairn-agy-auth-reject-');
    const agyDir = join(root, '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'antigravity-oauth-token-unified'),
      JSON.stringify({ email: 'user@example.com', access_token: 'expired-token' }),
      'utf8',
    );

    const capturedEnvFile = join(root, 'captured-env.json');
    const scriptPath = join(root, 'fake-agy.mjs');
    writeFileSync(
      scriptPath,
      [
        `#!${process.execPath}`,
        "import { writeFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === 1) {',
        `    writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify({ NO_BROWSER: process.env.NO_BROWSER, BROWSER: process.env.BROWSER }), 'utf8');`,
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { _meta: { antigravity: { tier: true } } } } }) + "\\n");',
        '  } else if (msg.id === 2) {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32001, message: "You are not logged into Antigravity" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );

    const status = await probeAntigravityLocalPlanStatus(
      scriptPath,
      { HOME: root, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      { timeoutMs: 2_000 },
    );
    expect(status).toEqual({ kind: 'auth-rejected' });
    const captured = JSON.parse(readFileSync(capturedEnvFile, 'utf8')) as {
      NO_BROWSER?: string;
      BROWSER?: string;
    };
    expect(captured.NO_BROWSER).toBe('1');
    expect(captured.BROWSER).toBe('false');
  });
});
