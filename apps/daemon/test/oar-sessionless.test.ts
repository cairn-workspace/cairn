import type { AvailableInstallation } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import {
  collectAgySessionlessInventory,
  createAgySessionlessOperations,
  pushAntigravityInventory,
  type SessionlessRuntime,
} from '../src/runtime/oar/sessionless.js';

const AVAILABLE: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/agy',
  version: '1.5.25',
};

function fakeRuntime(overrides: Partial<SessionlessRuntime> = {}): SessionlessRuntime {
  return {
    installation: async () => AVAILABLE,
    sessionCapabilities: () => ({ steer: true, taskEventTypes: [] }),
    refusedSessionOptions: {},
    manualCompaction: {
      kind: 'unsupported',
      reason: 'The CLI advertises /compact, but no structured contract is verified.',
    },
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', default: true }],
    }),
    authStatus: async () => ({ kind: 'logged_in', source: 'agy auth status' }),
    accountUsage: async () => ({
      kind: 'available',
      plan: 'Google AI Pro',
      rateLimited: false,
      windows: [{ label: 'Gemini Models', usedRatio: 0.25 }],
    }),
    checkUpdate: async () => ({
      kind: 'ok',
      installed: '1.5.25',
      latest: '1.5.25',
      updateAvailable: false,
      source: 'agy update --check',
    }),
    upgrade: async () => ({
      kind: 'current',
      version: '1.5.25',
      check: {
        kind: 'ok',
        installed: '1.5.25',
        latest: '1.5.25',
        updateAvailable: false,
        source: 'agy update --check',
      },
    }),
    ...overrides,
  };
}

describe('AGY sessionless installation and capabilities', () => {
  test('reports an available installation with version and command', async () => {
    const ops = createAgySessionlessOperations(fakeRuntime());
    await expect(ops.installation()).resolves.toEqual({
      kind: 'ok',
      value: {
        kind: 'available',
        via: 'executable',
        version: '1.5.25',
        command: '/usr/local/bin/agy',
      },
    });
  });

  test('returns installed session capabilities for an available installation', async () => {
    const ops = createAgySessionlessOperations(fakeRuntime());
    await expect(ops.installedSessionCapabilities()).resolves.toMatchObject({
      kind: 'ok',
      value: { steer: true },
    });
  });

  test('reports a missing installation honestly instead of throwing', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    );
    await expect(ops.installation()).resolves.toEqual({ kind: 'ok', value: { kind: 'not_found' } });
    await expect(ops.accountUsage()).resolves.toMatchObject({
      kind: 'unsupported',
      operation: 'accountUsage',
      code: 'not_found',
    });
  });

  test('reports a missing installation probe as unsupported', async () => {
    const ops = createAgySessionlessOperations(fakeRuntime({ installation: undefined }));
    await expect(ops.listModels()).resolves.toMatchObject({
      kind: 'unsupported',
      operation: 'listModels',
      code: 'capability_unavailable',
    });
  });
});

describe('AGY sessionless inventory and updates', () => {
  test('lists the models the runtime will accept', async () => {
    const ops = createAgySessionlessOperations(fakeRuntime());
    await expect(ops.listModels()).resolves.toEqual({
      kind: 'ok',
      value: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', default: true }],
    });
  });

  test('passes on the effort a session uses when none is set', async () => {
    const model = { id: 'm', effortLevels: ['low', 'medium'], defaultEffort: 'medium' };
    const ops = createAgySessionlessOperations(
      fakeRuntime({ listModels: async () => ({ kind: 'ok', models: [model] }) }),
    );
    await expect(ops.listModels()).resolves.toEqual({ kind: 'ok', value: [model] });
  });

  test('reports an available update', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({
        checkUpdate: async () => ({
          kind: 'ok',
          installed: '1.5.25',
          latest: '1.6.0',
          updateAvailable: true,
          channel: 'stable',
          source: 'agy update --check',
        }),
      }),
    );
    await expect(ops.checkUpdate()).resolves.toEqual({
      kind: 'ok',
      value: {
        kind: 'ok',
        installed: '1.5.25',
        latest: '1.6.0',
        updateAvailable: true,
        channel: 'stable',
        source: 'agy update --check',
      },
    });
  });
});

describe('AGY sessionless honest failures', () => {
  test('reports a missing capability facet as unsupported', async () => {
    const ops = createAgySessionlessOperations(fakeRuntime({ accountUsage: undefined }));
    await expect(ops.accountUsage()).resolves.toMatchObject({
      kind: 'unsupported',
      operation: 'accountUsage',
      code: 'capability_unavailable',
    });
  });

  test('reports an unsupported quota instead of fabricating usage', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({
        accountUsage: async () => ({ kind: 'unsupported', reason: 'quota_unavailable' }),
      }),
    );
    await expect(ops.accountUsage()).resolves.toMatchObject({
      kind: 'unsupported',
      operation: 'accountUsage',
      code: 'quota_unavailable',
    });
  });

  test('turns a runtime failure into a typed unavailable result', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({
        authStatus: async () => {
          throw new Error('keychain is locked');
        },
      }),
    );
    const result = await ops.authStatus();
    expect(result).toMatchObject({
      kind: 'unavailable',
      operation: 'authStatus',
      code: 'operation_failed',
    });
    expect(JSON.stringify(result)).toContain('keychain is locked');
  });
});

describe('AGY sessionless redaction', () => {
  test('redacts emails, oauth tokens, and raw auth paths from operator summaries', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({
        authStatus: async () => ({
          kind: 'logged_in',
          source: '/home/operator/.gemini/antigravity-cli/antigravity-oauth-token',
          account: { email: 'operator@example.com', plan: 'Google AI Pro', method: 'oauth' },
        }),
        accountUsage: async () => ({
          kind: 'available',
          email: 'operator@example.com',
          rateLimited: false,
          windows: [{ label: 'Gemini Models', usedRatio: 0.25 }],
        }),
        upgrade: async () => ({
          kind: 'upgraded',
          from: '1.5.20',
          to: '1.5.25',
          output: 'Authorization: Bearer ya29.a0AfH6SMBexampleOAuthToken1234567890',
        }),
      }),
    );

    const auth = await ops.authStatus();
    expect(auth).toMatchObject({
      kind: 'ok',
      value: {
        kind: 'logged_in',
        source: '[REDACTED_PATH]',
        account: { email: '[REDACTED_EMAIL]', plan: 'Google AI Pro' },
      },
    });

    const usage = await ops.accountUsage();
    expect(usage).toMatchObject({ kind: 'ok', value: { email: '[REDACTED_EMAIL]' } });

    const upgraded = await ops.upgrade();
    const serialized = JSON.stringify(upgraded);
    expect(serialized).not.toContain('ya29.');
    expect(serialized).not.toContain('operator@example.com');
    expect(serialized).toContain('[REDACTED]');
  });
});

describe('AGY sessionless inventory reporting', () => {
  test('collects the six redacted facets the server stores', async () => {
    const ops = createAgySessionlessOperations(fakeRuntime());
    await expect(collectAgySessionlessInventory(ops)).resolves.toMatchObject({
      installation: { kind: 'ok' },
      capabilities: { kind: 'ok' },
      models: { kind: 'ok' },
      auth: { kind: 'ok' },
      quota: { kind: 'ok' },
      update: { kind: 'ok' },
    });
  });

  test('posts the redacted inventory to the machine runtime endpoint', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({
        authStatus: async () => ({
          kind: 'logged_in',
          source: '/home/operator/.gemini/antigravity-cli/antigravity-oauth-token',
          account: { email: 'operator@example.com', plan: 'Google AI Pro', method: 'oauth' },
        }),
        accountUsage: async () => ({
          kind: 'available',
          email: 'operator@example.com',
          rateLimited: false,
          windows: [{ label: 'Gemini Models', usedRatio: 0.25 }],
        }),
        checkUpdate: async () => ({
          kind: 'ok',
          installed: '1.5.25',
          latest: '1.5.25',
          updateAvailable: false,
          source: 'agy update --check (ya29.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)',
        }),
      }),
    );
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await pushAntigravityInventory({
      serverUrl: 'https://cairn.example.com',
      machineToken: 'machine-token-123',
      fetch: fakeFetch,
      operations: ops,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://cairn.example.com/api/machine/oar/runtimes/antigravity');
    const init = seen[0]?.init ?? {};
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer machine-token-123');
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual([
      'auth',
      'capabilities',
      'installation',
      'models',
      'quota',
      'update',
    ]);
    const serialized = JSON.stringify(sent);
    expect(serialized).not.toContain('operator@example.com');
    expect(serialized).not.toContain('ya29.');
    expect(serialized).toContain('[REDACTED_EMAIL]');
  });

  test('fails loudly when the server rejects the report', async () => {
    const fakeFetch = (async () =>
      new Response('unauthorized', {
        status: 401,
        statusText: 'Unauthorized',
      })) as typeof fetch;

    await expect(
      pushAntigravityInventory({
        serverUrl: 'https://cairn.example.com',
        machineToken: 'expired',
        fetch: fakeFetch,
        operations: createAgySessionlessOperations(fakeRuntime()),
      }),
    ).rejects.toThrow('401');
  });

  test('preserves window id, durationMs, and scope in accountUsage summaries', async () => {
    const ops = createAgySessionlessOperations(
      fakeRuntime({
        accountUsage: async () => ({
          kind: 'available',
          rateLimited: false,
          windows: [
            {
              id: 'gemini-5h',
              label: 'Gemini · 5 hours',
              usedRatio: 0.4,
              durationMs: 18_000_000,
              scope: { kind: 'account' },
            },
            {
              id: '3p-weekly',
              label: 'Claude Sonnet · Weekly',
              usedRatio: 0.75,
              durationMs: 604_800_000,
              scope: { kind: 'models', name: 'Claude Sonnet' },
            },
          ],
        }),
      }),
    );

    const usage = await ops.accountUsage();
    expect(usage).toEqual({
      kind: 'ok',
      value: {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini · 5 hours',
            usedRatio: 0.4,
            durationMs: 18_000_000,
            scope: { kind: 'account' },
          },
          {
            id: '3p-weekly',
            label: 'Claude Sonnet · Weekly',
            usedRatio: 0.75,
            durationMs: 604_800_000,
            scope: { kind: 'models', name: 'Claude Sonnet' },
          },
        ],
      },
    });
  });
});
