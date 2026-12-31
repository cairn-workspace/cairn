import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  bindDeviceKey,
  ensureDeviceKey,
  mintAccessToken,
  proveDeviceKey,
  readDeviceKey,
  storedMachineBearer,
} from '../src/node/runner-credential.js';
import {
  MACHINE_CREDENTIAL_SIGNATURE_PURPOSE,
  MACHINE_ENROLL_CHALLENGE_SUBJECT,
} from '../src/protocol/machine-wire.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-runner-cred-'));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('runner-credential', () => {
  test('ensureDeviceKey generates, persists with 0600 mode on POSIX, and reloads the same key', () => {
    const home = makeTempHome();
    expect(readDeviceKey(home)).toBeUndefined();

    const created = ensureDeviceKey(home);
    const reloaded = readDeviceKey(home);
    expect(reloaded?.publicKey).toBe(created.publicKey);
    expect(ensureDeviceKey(home).publicKey).toBe(created.publicKey);

    if (process.platform !== 'win32') {
      const mode = statSync(join(home, 'device.json')).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  test('readDeviceKey returns undefined on corrupt JSON or invalid key bytes', () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'device.json'), '{not-json', 'utf8');
    expect(readDeviceKey(home)).toBeUndefined();

    writeFileSync(
      join(home, 'device.json'),
      JSON.stringify({
        deviceId: 'a'.repeat(32),
        devicePublicKey: 'bad',
        devicePrivateKey: 'not-a-valid-der-key',
      }),
      'utf8',
    );
    expect(readDeviceKey(home)).toBeUndefined();
  });

  test('proveDeviceKey signs enroll challenge with ed25519 key and returns undefined on failure', async () => {
    const home = makeTempHome();
    const key = ensureDeviceKey(home);
    const challenge = 'chal-enroll-1234567890';
    const proof = await proveDeviceKey('https://host.test', key, async (input) => {
      expect(String(input)).toBe('https://host.test/api/machine/credential/challenge');
      return jsonResponse({ challenge });
    });

    expect(proof).toBeDefined();
    expect(proof?.devicePublicKey).toBe(key.publicKey);
    expect(proof?.deviceChallenge).toBe(challenge);
    const pubKey = createPublicKey({
      key: Buffer.from(key.publicKey, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    const ok = verify(
      null,
      Buffer.from(
        `${MACHINE_CREDENTIAL_SIGNATURE_PURPOSE}\n${MACHINE_ENROLL_CHALLENGE_SUBJECT}\n${challenge}`,
        'utf8',
      ),
      pubKey,
      Buffer.from(proof?.deviceSignature ?? '', 'base64url'),
    );
    expect(ok).toBe(true);

    const failed = await proveDeviceKey('https://host.test', key, async () =>
      jsonResponse({ error: 'nope' }, 500),
    );
    expect(failed).toBeUndefined();
  });

  test('bindDeviceKey maps 200/404/405/401/403 and throws on unexpected 5xx status', async () => {
    const home = makeTempHome();
    const key = ensureDeviceKey(home);
    expect(
      await bindDeviceKey('https://h.test', 'tok', key, async () => jsonResponse({}, 200)),
    ).toBe('bound');
    expect(
      await bindDeviceKey('https://h.test', 'tok', key, async () => jsonResponse({}, 404)),
    ).toBe('unsupported');
    expect(
      await bindDeviceKey('https://h.test', 'tok', key, async () => jsonResponse({}, 405)),
    ).toBe('unsupported');
    expect(
      await bindDeviceKey('https://h.test', 'tok', key, async () => jsonResponse({}, 401)),
    ).toBe('rejected');
    expect(
      await bindDeviceKey('https://h.test', 'tok', key, async () => jsonResponse({}, 403)),
    ).toBe('rejected');
    await expect(
      bindDeviceKey('https://h.test', 'tok', key, async () => jsonResponse({}, 503)),
    ).rejects.toThrow(/bind device key failed: 503/);
  });

  test('mintAccessToken exchanges signed challenge for token and returns rejected on 401/403', async () => {
    const home = makeTempHome();
    const key = ensureDeviceKey(home);
    const minted = await mintAccessToken('https://h.test', 'mach-1', key, async (input) => {
      if (String(input).endsWith('/challenge')) return jsonResponse({ challenge: 'chal-mint-1' });
      return jsonResponse({ token: 'cmt1.minted-tok-1', expiresInMs: 60_000 });
    });
    expect(minted).toEqual({ token: 'cmt1.minted-tok-1', expiresInMs: 60_000 });

    const rejected = await mintAccessToken('https://h.test', 'mach-1', key, async (input) => {
      if (String(input).endsWith('/challenge')) return jsonResponse({ challenge: 'chal-mint-2' });
      return jsonResponse({}, 401);
    });
    expect(rejected).toBe('rejected');
  });

  test('storedMachineBearer prefers minted token and falls back to static token on rejection or error', async () => {
    const home = makeTempHome();
    expect(
      await storedMachineBearer(home, { machineId: 'm-1', token: 'legacy-tok' }, 'https://h.test'),
    ).toBe('legacy-tok');

    ensureDeviceKey(home);
    const minted = await storedMachineBearer(
      home,
      { machineId: 'm-1', token: 'legacy-tok' },
      'https://h.test',
      async (input) => {
        if (String(input).endsWith('/challenge')) return jsonResponse({ challenge: 'chal-3' });
        return jsonResponse({ token: 'cmt1.test-111', expiresInMs: 30_000 });
      },
    );
    expect(minted).toBe('cmt1.test-111');

    const fallback = await storedMachineBearer(
      home,
      { machineId: 'm-1', token: 'legacy-tok' },
      'https://h.test',
      async () => jsonResponse({}, 500),
    );
    expect(fallback).toBe('legacy-tok');
  });
});
