import type { AvailableInstallation } from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

const bridgeCloseMock = vi.fn<() => Promise<void>>();

vi.mock('../src/mcp/mcp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mcp/mcp.js')>();
  return {
    ...actual,
    startHostToolsBridge: vi.fn(async () => ({
      socketPath: '/tmp/fake-host-tools.sock',
      close: bridgeCloseMock,
    })),
    startHttpHostToolsBridge: vi.fn(async () => ({
      server: { name: 'cairn-host-tools', transport: 'http', url: 'http://127.0.0.1:0/mcp' },
      close: bridgeCloseMock,
    })),
  };
});

import { type OarRuntimeClient, runOarWorkerSession } from '../src/engine/adapter.js';
import {
  readCodebuddyAccountUsage,
  resolveCodebuddyBillingBaseUrl,
} from '../src/usage/codebuddy-usage.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/codebuddy',
  version: 'test',
};

describe('oar-runtime error visibility (#6365)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    bridgeCloseMock.mockReset();
  });

  it('warns when codebuddy account endpoint URL is malformed', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const baseUrl = resolveCodebuddyBillingBaseUrl({
      endpoint: 'not a valid url',
      isOversea: true,
    });

    expect(baseUrl).toBe('https://www.codebuddy.ai');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('codebuddy-usage');
  });

  it('warns when codebuddy paid packages cycle bounds lookup throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let callIndex = 0;
    const fetchImpl: typeof fetch = vi.fn<typeof fetch>(async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              SubscriptionPackageCode: 'pro-monthly',
              TotalRemaining: 80,
              TotalQuota: 100,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error('paid packages timeout');
    });

    const snapshot = await readCodebuddyAccountUsage(
      INSTALLATION,
      { env: {} },
      {
        queryAccount: async () => ({
          token: 'tok-test',
          isOversea: true,
        }),
        fetchImpl,
      },
    );

    expect(snapshot.kind).toBe('available');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('codebuddy-usage');
    expect(logged).toContain('paid packages timeout');
  });

  it('warns when hostToolsBridge.close throws during adapter finally cleanup', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    bridgeCloseMock.mockRejectedValueOnce(new Error('bridge socket busy'));

    let lastGlobalSeq = 0;
    const append = vi.fn((input: StreamAppendRequest): Promise<StreamAppendResponse> => {
      lastGlobalSeq += input.records.length;
      return Promise.resolve({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq,
      });
    });
    const reportStatus = vi.fn((_input: MachineOarSessionStatusBody) => Promise.resolve());
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        throw new Error('openSession aborted');
      },
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-err-vis',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hi',
        cwd: '/tmp',
      },
      {
        createClient: () => client,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        hostToolsBridge: {
          directory: '/tmp',
          runnerCommand: 'node',
          forceStdioBridge: true,
          createTools: async () => [],
        },
      },
    );
    expect(result.status).toBe('failed');

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('oar-runtime');
    expect(logged).toContain('bridge socket busy');
  });
});
