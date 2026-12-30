import { chmodSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalTranscribeService,
  type TranscribeEngine,
  type TranscribeSocketLike,
} from '../src/machine/transcribe/transcribe-service.js';
import {
  type LoginFlowContext,
  startRunnerLogin,
} from '../src/runtime/oar/runner-accounts/login.js';

describe('daemon error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      try {
        chmodSync(dir, 0o700);
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns when runner-accounts login onEvent callback throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = {
      pendingSignOuts: new Map(),
      vendors: {
        claude: { accounts: {} },
      },
    } as unknown as LoginFlowContext;

    await startRunnerLogin(ctx, {
      loginId: 'login-1',
      vendor: 'claude',
      accountId: 'missing-acct',
      onEvent: async () => {
        throw new Error('sse stream closed');
      },
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('runner-accounts');
    expect(logged).toContain('sse stream closed');
  });

  it('logs when transcribe sendFrame or session.cancel throws', async () => {
    const logs: string[] = [];
    const engine: TranscribeEngine = {
      name: 'mock-engine',
      isAvailable: () => true,
      load: async () => {},
      unload: async () => {},
      createSession: () => ({
        pushAudio: async () => null,
        finish: async () => '',
        cancel: () => {
          throw new Error('native cancel fault');
        },
      }),
    };

    const service = createLocalTranscribeService({
      engine,
      log: (line) => logs.push(line),
    });

    const socket: TranscribeSocketLike = {
      readyState: 1,
      send: () => {
        throw new Error('ws pipe broken');
      },
      close: () => {},
      addEventListener: () => {},
    };

    await service.attach(socket, { sampleRate: 16_000, channels: 1, hints: [] });
    await service.dispose();

    expect(logs.some((line) => line.includes('ws pipe broken'))).toBe(true);
    expect(logs.some((line) => line.includes('native cancel fault'))).toBe(true);
  });
});
