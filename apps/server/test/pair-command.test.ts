import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ENV_VARS, PAIRING_CODE_TTL_MS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { listPairingGrants, redeemPairingGrant } from '../src/services/machines/paired-devices.js';
import { runPairCommand } from '../src/system/pair-command.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createIo(env: NodeJS.ProcessEnv) {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      env,
      writeOut(text: string) {
        stdout += text;
      },
      writeErr(text: string) {
        stderr += text;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe('runPairCommand', () => {
  test('issues a single-use pairing code in JSON mode and persists it in server.db', () => {
    const home = makeTestTempDir('cairn-pair-cmd-json-');
    tempDirs.push(home);
    const harness = createIo({ [ENV_VARS.home]: home });

    const code = runPairCommand(['--json'], harness.io);

    expect(code).toBe(0);
    expect(harness.stderr).toBe('');
    const payload = JSON.parse(harness.stdout) as {
      id: string;
      code: string;
      expiresAt: number;
      ttlSeconds: number;
      environmentId: string;
    };
    expect(payload.id.length).toBeGreaterThan(0);
    expect(payload.code.length).toBeGreaterThanOrEqual(24);
    expect(payload.ttlSeconds).toBe(Math.floor(PAIRING_CODE_TTL_MS / 1000));
    expect(payload.expiresAt).toBeGreaterThan(Date.now());
    expect(payload.environmentId.length).toBeGreaterThan(0);

    const dbPath = join(home, 'server', 'server.db');
    expect(existsSync(dbPath)).toBe(true);
    const opened = openDbWithHandle(dbPath);
    try {
      expect(listPairingGrants(opened.db).map((g) => g.id)).toContain(payload.id);
      expect(redeemPairingGrant(opened.db, payload.code)).toBe(true);
      expect(redeemPairingGrant(opened.db, payload.code)).toBe(false);
    } finally {
      opened.close();
    }
  });

  test('outputs human-readable pairing instructions and reuses environmentId', () => {
    const home = makeTestTempDir('cairn-pair-cmd-text-');
    tempDirs.push(home);
    const first = createIo({ [ENV_VARS.home]: home });
    const second = createIo({ [ENV_VARS.home]: home });

    expect(runPairCommand([], first.io)).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toContain('One-time pairing code:');
    expect(first.stdout).toContain('Environment ID:');
    expect(first.stdout).toContain('single-use');

    const envMatch = first.stdout.match(/Environment ID:\s+(\S+)/);
    expect(envMatch?.[1]).toBeTruthy();

    expect(runPairCommand(['--json'], second.io)).toBe(0);
    const secondPayload = JSON.parse(second.stdout) as { environmentId: string };
    expect(secondPayload.environmentId).toBe(envMatch?.[1]);
  });

  test('rejects unknown CLI flags with exit code 1', () => {
    const home = makeTestTempDir('cairn-pair-cmd-flag-');
    tempDirs.push(home);
    const harness = createIo({ [ENV_VARS.home]: home });

    const code = runPairCommand(['--bogus'], harness.io);

    expect(code).toBe(1);
    expect(harness.stdout).toBe('');
    expect(harness.stderr).toContain('Unknown option for `cairn pair`: --bogus');
    expect(existsSync(join(home, 'server', 'server.db'))).toBe(false);
  });

  test('refuses to issue a pairing code when auth is explicitly disabled', () => {
    const home = makeTestTempDir('cairn-pair-cmd-auth-off-');
    tempDirs.push(home);
    const harness = createIo({ [ENV_VARS.home]: home, [ENV_VARS.auth]: '  OFF  ' });

    const code = runPairCommand(['--json'], harness.io);

    expect(code).toBe(1);
    expect(harness.stdout).toBe('');
    expect(harness.stderr).toContain(`${ENV_VARS.auth}=off`);
    expect(existsSync(join(home, 'server', 'server.db'))).toBe(false);
  });
});
