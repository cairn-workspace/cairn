import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  generateOwnerPassword,
  hasOwnerPassword,
  OWNER_PASSWORD_FILE_NAME,
  ownerPasswordPath,
  runPasswordCommand,
  verifyOwnerPassword,
  writeOwnerPassword,
} from '../src/node/owner-password.js';
import { OWNER_PASSWORD_MIN_CHARS } from '../src/tools/remote-access.js';
import { ENV_VARS } from '../src/ui-tokens/brand.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-owner-pw-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('owner-password', () => {
  it('computes the owner password file path under homeDir', () => {
    expect(ownerPasswordPath('/tmp/cairn-home')).toBe(
      join('/tmp/cairn-home', OWNER_PASSWORD_FILE_NAME),
    );
  });

  it('rejects passwords shorter than OWNER_PASSWORD_MIN_CHARS', () => {
    const home = makeTempDir();
    const tooShort = 'a'.repeat(OWNER_PASSWORD_MIN_CHARS - 1);
    expect(() => writeOwnerPassword(home, tooShort)).toThrow(
      `password needs at least ${OWNER_PASSWORD_MIN_CHARS} characters`,
    );
    expect(hasOwnerPassword(home)).toBe(false);
  });

  it('writes nested directories, enforces 0600 permissions, and verifies passwords', () => {
    const root = makeTempDir();
    const nestedHome = join(root, 'deep', 'nested', 'home');
    const password = 'correct-horse-battery-staple';

    expect(hasOwnerPassword(nestedHome)).toBe(false);
    expect(verifyOwnerPassword(nestedHome, password)).toBe(false);

    writeOwnerPassword(nestedHome, password);

    expect(hasOwnerPassword(nestedHome)).toBe(true);
    expect(verifyOwnerPassword(nestedHome, password)).toBe(true);
    expect(verifyOwnerPassword(nestedHome, 'wrong-password-value')).toBe(false);
    expect(statSync(ownerPasswordPath(nestedHome)).mode & 0o777).toBe(0o600);
  });

  it('treats malformed or schema-invalid stored files as absent', () => {
    const home = makeTempDir();
    const filePath = ownerPasswordPath(home);

    const badPayloads = [
      '{not-json',
      JSON.stringify({ salt: 123, hash: 'abc', cost: 16384 }),
      JSON.stringify({ salt: 'abc', hash: 123, cost: 16384 }),
      JSON.stringify({ salt: 'abc', hash: 'def', cost: '16384' }),
    ];

    for (const payload of badPayloads) {
      writeFileSync(filePath, payload, 'utf8');
      expect(hasOwnerPassword(home)).toBe(false);
      expect(verifyOwnerPassword(home, 'any-valid-password')).toBe(false);
    }
  });

  it('generates distinct base64url passwords meeting minimum length', () => {
    const first = generateOwnerPassword();
    const second = generateOwnerPassword();
    expect(first.length).toBeGreaterThanOrEqual(OWNER_PASSWORD_MIN_CHARS);
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(first).not.toBe(second);
  });

  it('rotates password via runPasswordCommand and prints instructions', () => {
    const home = makeTempDir();
    let output = '';

    const exitCode = runPasswordCommand({
      env: { [ENV_VARS.home]: home },
      writeOut(text: string) {
        output += text;
      },
    });

    expect(exitCode).toBe(0);
    const match = /^New sign-in password: ([A-Za-z0-9_-]+)\n/.exec(output);
    expect(match).not.toBeNull();
    const generated = match?.[1] ?? '';
    expect(output).toContain(ownerPasswordPath(home));
    expect(hasOwnerPassword(home)).toBe(true);
    expect(verifyOwnerPassword(home, generated)).toBe(true);
  });
});
