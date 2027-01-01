import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findAntigravityVerificationFailure } from '../src/engine/oar/runner-accounts/antigravity-verify.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ag-verify-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('antigravity-verify', () => {
  it('returns null when no logs or fallback detail match verification failure', () => {
    const dir = makeTempDir();
    expect(findAntigravityVerificationFailure(dir)).toBeNull();
    expect(findAntigravityVerificationFailure(dir, '   ')).toBeNull();
    expect(findAntigravityVerificationFailure(dir, 'unrelated error')).toBeNull();
  });

  it('extracts and cleans https validation_url from cli.log', () => {
    const dir = makeTempDir();
    const cliDir = join(dir, 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(
      join(cliDir, 'cli.log'),
      'ERR PERMISSION_DENIED (code 403): Verify your account to continue. {"validation_url":"https://accounts.google.com/verify?id=42.,;"}',
    );

    const failure = findAntigravityVerificationFailure(dir);
    expect(failure).toEqual({
      validationUrl: 'https://accounts.google.com/verify?id=42',
      message:
        'Google requires account verification before using Antigravity. Open https://accounts.google.com/verify?id=42 to verify your account, then try again.',
    });
  });

  it('prefers the newest candidate log file in log/ and ignores non-https URLs', () => {
    const dir = makeTempDir();
    const logDir = join(dir, 'antigravity-cli', 'log');
    mkdirSync(logDir, { recursive: true });
    const older = join(logDir, 'cli-old.log');
    const newer = join(logDir, 'cli-new.log');
    writeFileSync(
      older,
      'PERMISSION_DENIED (code 403): Verify your account to continue validation_url=https://accounts.google.com/old',
    );
    writeFileSync(
      newer,
      'PERMISSION_DENIED (code 403): Verify your account to continue validation_url=http://insecure.example/verify',
    );
    utimesSync(older, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    utimesSync(newer, new Date(1_700_000_100_000), new Date(1_700_000_100_000));

    const failure = findAntigravityVerificationFailure(dir);
    expect(failure).toEqual({
      message:
        'Google requires account verification before using Antigravity. Verify your Google account, then try again.',
    });
  });

  it('falls back to fallbackDetail when log files have no verification error', () => {
    const dir = makeTempDir();
    const cliDir = join(dir, 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, 'cli.log'), 'normal startup log');

    const failure = findAntigravityVerificationFailure(
      dir,
      'PERMISSION_DENIED (code 403): Verify your account to continue; validation_url: https://accounts.google.com/fallback',
    );
    expect(failure?.validationUrl).toBe('https://accounts.google.com/fallback');
  });
});
