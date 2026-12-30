import type { AvailableInstallation } from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const bridgeCloseMock = vi.fn<() => Promise<void>>();
const proxyMocks = vi.hoisted(() => ({
  lazyStdioMcp: vi.fn(),
}));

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

vi.mock('../src/mcp/stdio-mcp-proxy.js', () => ({
  lazyStdioMcp: proxyMocks.lazyStdioMcp,
}));

import { type OarRuntimeClient, runOarWorkerSession } from '../src/engine/adapter.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/pi',
  version: 'test',
};

function makeCallbacks() {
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
  return { append, reportStatus };
}

function makeClient(): OarRuntimeClient {
  return {
    probeInstallation: async () => INSTALLATION,
    openSession: async () => {
      throw new Error('should not reach openSession');
    },
  };
}

describe('runOarWorkerSession finally cleanup isolation', () => {
  beforeEach(() => {
    bridgeCloseMock.mockReset();
    bridgeCloseMock.mockResolvedValue(undefined);
    proxyMocks.lazyStdioMcp.mockReset();
  });

  test('sync throw in hostToolsCleanups still closes bridge, remaining cleanups, and stdioMcpProxies without masking original error', async () => {
    const secondCleanup = vi.fn();
    const proxyClose = vi.fn().mockResolvedValue(undefined);
    proxyMocks.lazyStdioMcp.mockReturnValueOnce({
      slug: 'stdio-a',
      tools: [],
      discover: vi.fn().mockResolvedValue([]),
      close: proxyClose,
    });
    const { append, reportStatus } = makeCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-sync-cleanup',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
      {
        createClient: makeClient,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        resolveRuntimeEnv: async () => {
          throw new Error('original env failure');
        },
        resolveStdioMcpServers: async () => [{ slug: 'stdio-a', command: 'node', args: [] }],
        hostToolsBridge: {
          directory: '/tmp',
          runnerCommand: 'node',
          forceStdioBridge: true,
          createTools: async (_input, live) => {
            live.onDispose?.(() => {
              throw new Error('sync cleanup boom');
            });
            live.onDispose?.(secondCleanup);
            return [];
          },
        },
      },
    );
    expect(result).toMatchObject({ status: 'failed', error: 'original env failure' });

    expect(secondCleanup).toHaveBeenCalledTimes(1);
    expect(bridgeCloseMock).toHaveBeenCalledTimes(1);
    expect(proxyClose).toHaveBeenCalledTimes(1);
  });

  test('hostToolsBridge.close() rejection still closes stdioMcpProxies without masking original error', async () => {
    bridgeCloseMock.mockRejectedValueOnce(
      new Error('EISDIR: illegal operation on a directory, unlink'),
    );
    const proxyClose = vi.fn().mockResolvedValue(undefined);
    proxyMocks.lazyStdioMcp.mockReturnValueOnce({
      slug: 'stdio-b',
      tools: [],
      discover: vi.fn().mockResolvedValue([]),
      close: proxyClose,
    });
    const { append, reportStatus } = makeCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-bridge-close-reject',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
      {
        createClient: makeClient,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        resolveRuntimeEnv: async () => {
          throw new Error('original env failure');
        },
        resolveStdioMcpServers: async () => [{ slug: 'stdio-b', command: 'node', args: [] }],
        hostToolsBridge: {
          directory: '/tmp',
          runnerCommand: 'node',
          forceStdioBridge: true,
          tools: [],
        },
      },
    );
    expect(result).toMatchObject({ status: 'failed', error: 'original env failure' });

    expect(bridgeCloseMock).toHaveBeenCalledTimes(1);
    expect(proxyClose).toHaveBeenCalledTimes(1);
  });

  test('sync throw in one stdioMcpProxy.close() still closes remaining proxies without masking original error', async () => {
    const firstProxyClose = vi.fn(() => {
      throw new Error('sync proxy close boom');
    });
    const secondProxyClose = vi.fn().mockResolvedValue(undefined);
    proxyMocks.lazyStdioMcp
      .mockReturnValueOnce({
        slug: 'stdio-1',
        tools: [],
        discover: vi.fn().mockResolvedValue([]),
        close: firstProxyClose,
      })
      .mockReturnValueOnce({
        slug: 'stdio-2',
        tools: [],
        discover: vi.fn().mockResolvedValue([]),
        close: secondProxyClose,
      });
    const { append, reportStatus } = makeCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-mcp-throw',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
      {
        createClient: makeClient,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        resolveRuntimeEnv: async () => {
          throw new Error('original env failure');
        },
        resolveStdioMcpServers: async () => [
          { slug: 'stdio-1', command: 'node', args: [] },
          { slug: 'stdio-2', command: 'node', args: [] },
        ],
        hostToolsBridge: {
          directory: '/tmp',
          runnerCommand: 'node',
          forceStdioBridge: true,
          tools: [],
        },
      },
    );
    expect(result).toMatchObject({ status: 'failed', error: 'original env failure' });

    expect(firstProxyClose).toHaveBeenCalledTimes(1);
    expect(secondProxyClose).toHaveBeenCalledTimes(1);
  });
});
