import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { runTokenCommand } from '../src/node/token-command.js';
import { ACCESS_TOKEN_FILE_NAME, parseAccessTokenFile } from '../src/tools/access-token-file.js';
import { ENV_VARS } from '../src/ui-tokens/brand.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-token-cmd-'));
  tempDirs.push(dir);
  return dir;
}

describe('runTokenCommand', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reports missing token when neither env nor file exists and treats empty env as unset', () => {
    const home = makeTempHome();
    const out: string[] = [];
    const code = runTokenCommand(
      { rotate: false, command: 'cairn' },
      {
        env: { [ENV_VARS.home]: home, [ENV_VARS.token]: '' },
        writeOut: (t) => out.push(t),
      },
    );
    expect(code).toBe(0);
    expect(out.join('')).toContain('No access token found yet.');
    expect(out.join('')).toContain('cairn token --rotate');
  });

  test('refuses rotation when token env var is set', () => {
    const home = makeTempHome();
    const out: string[] = [];
    const code = runTokenCommand(
      { rotate: true, command: 'cairn' },
      {
        env: { [ENV_VARS.home]: home, [ENV_VARS.token]: 'env-secret-token' },
        writeOut: (t) => out.push(t),
      },
    );
    expect(code).toBe(1);
    expect(out.join('')).toContain(ENV_VARS.token);
    expect(existsSync(join(home, ACCESS_TOKEN_FILE_NAME))).toBe(false);
  });

  test('rotates and persists a 64-hex token file, reads it back, and lets env override file', () => {
    const home = makeTempHome();
    const tokenPath = join(home, ACCESS_TOKEN_FILE_NAME);
    const rotateOut: string[] = [];

    expect(
      runTokenCommand(
        { rotate: true, command: 'cairn' },
        { env: { [ENV_VARS.home]: home }, writeOut: (t) => rotateOut.push(t) },
      ),
    ).toBe(0);

    expect(existsSync(tokenPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    }
    const persisted = parseAccessTokenFile(readFileSync(tokenPath, 'utf8'));
    expect(persisted).toMatch(/^[0-9a-f]{64}$/);
    expect(rotateOut.join('')).toContain(`New token: ${persisted}`);

    const readOut: string[] = [];
    expect(
      runTokenCommand(
        { rotate: false, command: 'cairn' },
        { env: { [ENV_VARS.home]: home }, writeOut: (t) => readOut.push(t) },
      ),
    ).toBe(0);
    expect(readOut.join('')).toContain(`${persisted}\n`);
    expect(readOut.join('')).toContain(`(from ${tokenPath})`);

    const envOut: string[] = [];
    expect(
      runTokenCommand(
        { rotate: false, command: 'cairn' },
        {
          env: { [ENV_VARS.home]: home, [ENV_VARS.token]: 'override-token' },
          writeOut: (t) => envOut.push(t),
        },
      ),
    ).toBe(0);
    expect(envOut.join('')).toContain('override-token\n');
    expect(envOut.join('')).toContain(`(from environment variable ${ENV_VARS.token})`);
  });
});
