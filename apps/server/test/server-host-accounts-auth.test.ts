import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  defaultPiProviderAuthFactory,
  isTerminal,
  loopbackTestRelayBaseUrl,
  toPayload,
} from '../src/services/machines/server-host-accounts-auth.js';
import { readJsonRecord } from '../src/services/machines/server-host-accounts-store.js';

const origRelayEnv = process.env.CAIRN_TEST_PI_OAUTH_BASE_URL;
const tempDirs: string[] = [];

afterEach(() => {
  if (origRelayEnv === undefined) {
    delete process.env.CAIRN_TEST_PI_OAUTH_BASE_URL;
  } else {
    process.env.CAIRN_TEST_PI_OAUTH_BASE_URL = origRelayEnv;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('server-host-accounts-auth', () => {
  test('isTerminal identifies completed, failed, and cancelled states', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('starting')).toBe(false);
    expect(isTerminal('enter-code')).toBe(false);
  });

  test('toPayload includes optional fields only when defined', () => {
    const base = {
      loginId: 'login-1',
      teamId: 'team-1',
      vendor: 'codex' as const,
      providerId: 'openai-codex' as const,
      state: 'enter-code' as const,
      controller: new AbortController(),
      ttlTimer: setTimeout(() => {}, 0),
      createdAt: 1,
      updatedAt: 1,
    };
    const minimal = toPayload(base);
    expect(minimal).toEqual({
      machineId: 'server',
      vendor: 'codex',
      loginId: 'login-1',
      state: 'enter-code',
    });
    expect('url' in minimal).toBe(false);
    expect('userCode' in minimal).toBe(false);
    expect('accountId' in minimal).toBe(false);
    expect('error' in minimal).toBe(false);

    const full = toPayload({
      ...base,
      url: 'https://example.test/auth',
      userCode: 'ABCD-1234',
      accountId: 'acc-1',
      error: 'boom',
    });
    expect(full).toEqual({
      machineId: 'server',
      vendor: 'codex',
      loginId: 'login-1',
      state: 'enter-code',
      url: 'https://example.test/auth',
      userCode: 'ABCD-1234',
      accountId: 'acc-1',
      error: 'boom',
    });
    clearTimeout(base.ttlTimer);
  });

  test('loopbackTestRelayBaseUrl accepts only loopback URLs', () => {
    delete process.env.CAIRN_TEST_PI_OAUTH_BASE_URL;
    expect(loopbackTestRelayBaseUrl()).toBeNull();
    process.env.CAIRN_TEST_PI_OAUTH_BASE_URL = 'https://example.com/relay';
    expect(loopbackTestRelayBaseUrl()).toBeNull();
    process.env.CAIRN_TEST_PI_OAUTH_BASE_URL = 'http://127.0.0.1:4321///';
    expect(loopbackTestRelayBaseUrl()).toBe('http://127.0.0.1:4321');
  });

  test('defaultPiProviderAuthFactory completes loopback relay login and writes auth/models', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-sha-auth-'));
    tempDirs.push(dir);
    const authPath = join(dir, 'auth.json');
    const modelsPath = join(dir, 'models.json');

    delete process.env.CAIRN_TEST_PI_OAUTH_BASE_URL;
    const realAuth = await defaultPiProviderAuthFactory({ authPath, modelsPath });
    expect(typeof realAuth.status).toBe('function');

    const server = createServer((req, res) => {
      if (req.url === '/oauth/device') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ verificationUri: 'http://127.0.0.1/verify', userCode: 'CODE-1' }));
        return;
      }
      if (req.url === '/oauth/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access: 'access-tok-1',
            refresh: 'refresh-tok-1',
            expires: Date.now() + 60_000,
            label: 'Test Codex',
            providerOverride: { baseUrl: 'http://127.0.0.1/v1' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bad server address');
    process.env.CAIRN_TEST_PI_OAUTH_BASE_URL = `http://127.0.0.1:${addr.port}`;

    try {
      const relayAuth = await defaultPiProviderAuthFactory({ authPath, modelsPath });
      const events: unknown[] = [];
      const controller = new AbortController();
      const status = await relayAuth.login('openai-codex', 'oauth', {
        signal: controller.signal,
        onEvent: (ev) => events.push(ev),
        prompt: async () => 'CODE-1',
      });
      expect(events).toEqual([
        { kind: 'device_code', verificationUri: 'http://127.0.0.1/verify', userCode: 'CODE-1' },
      ]);
      expect(status.label).toBe('Test Codex');
      const models = readJsonRecord(modelsPath);
      expect((models.providers as Record<string, unknown>)['openai-codex']).toEqual({
        baseUrl: 'http://127.0.0.1/v1',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
