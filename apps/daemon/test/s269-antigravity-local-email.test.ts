import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { probeAntigravityLocalEmail } from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 's269-agy-email-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('probeAntigravityLocalEmail', () => {
  test('reads id_token_email from agy 1.5.30+ antigravity-oauth-token-unified', () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
      JSON.stringify({
        auth_method: 'oauth-personal',
        unified: true,
        id_token_email: 'agy@example.com',
      }),
    );
    expect(probeAntigravityLocalEmail({ HOME: home })).toBe('agy@example.com');
  });

  test('falls back to JWT email from legacy antigravity-oauth-token', () => {
    const home = makeTempHome();
    const payload = Buffer.from(JSON.stringify({ email: 'legacy@example.com' })).toString(
      'base64url',
    );
    writeFileSync(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      JSON.stringify({ token: { id_token: `hdr.${payload}.sig` } }),
    );
    expect(probeAntigravityLocalEmail({ HOME: home })).toBe('legacy@example.com');
  });

  test('returns undefined when no token file exists or file is malformed', () => {
    const home = makeTempHome();
    expect(probeAntigravityLocalEmail({ HOME: home })).toBeUndefined();
    writeFileSync(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
      '{bad',
    );
    expect(probeAntigravityLocalEmail({ HOME: home })).toBeUndefined();
  });
});
