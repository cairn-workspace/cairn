import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime } from '@botiverse/oar';
import { afterEach, describe, expect, it } from 'vitest';
import {
  connectQwenProviderAuth,
  discoverRuntimeSkills,
  type OarRuntimeSession,
  probeOpencodeProviderAuth,
  probePiCliProviderAuth,
  probeQwenProviderAuth,
  runOarWorkerSession,
} from '../src/index.js';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const stubInstall: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/stub-cli',
  version: '2.4.1',
};

describe('s248 OAR auth, runtime.skills, and openVoyage integration', () => {
  it('probes OpenCode auth via createOpencodeProviderAuth and always closes the facade', async () => {
    let closed = false;
    const result = await probeOpencodeProviderAuth(stubInstall, {
      env: { XDG_DATA_HOME: '/tmp/oc' },
      createFacade: async () => ({
        listProviders: async () => [
          { providerId: 'anthropic', configured: true, method: 'oauth', label: 'Claude Pro' },
        ],
        loginProviders: () => [],
        status: async () => ({ providerId: 'anthropic', configured: true }),
        login: async () => ({ providerId: 'anthropic', configured: true }),
        setApiKey: async () => {},
        logout: async () => {},
        close: async () => {
          closed = true;
        },
      }),
    });
    expect(closed).toBe(true);
    expect(result).toEqual({
      kind: 'logged_in',
      account: { displayName: 'Claude Pro' },
    });
  });

  it('probes and connects Qwen provider auth via createQwenProviderAuth', async () => {
    const providers = await probeQwenProviderAuth(stubInstall, {
      cwd: '/tmp',
      createFacade: async () => ({
        listProviders: async () => [
          {
            id: 'dashscope',
            label: 'DashScope',
            protocol: 'openai',
            existingConfig: { hasApiKey: true },
          },
        ],
        connect: async () => ({
          success: true,
          providerId: 'dashscope',
          providerLabel: 'DashScope',
          authType: 'api-key',
        }),
      }),
    });
    expect(providers).toHaveLength(1);
    expect(providers[0]?.id).toBe('dashscope');

    const connected = await connectQwenProviderAuth(
      stubInstall,
      { providerId: 'dashscope', apiKey: 'test-key' },
      {
        createFacade: async () => ({
          listProviders: async () => [],
          connect: async (opts) => ({
            success: true,
            providerId: opts.providerId,
            providerLabel: 'DashScope',
            authType: 'api-key',
          }),
        }),
      },
    );
    expect(connected.success).toBe(true);
    expect(connected.providerId).toBe('dashscope');
  });

  it('probes Pi CLI provider auth via createPiCliProviderAuth', async () => {
    const statuses = await probePiCliProviderAuth(stubInstall, {
      env: { HOME: '/tmp/pi-home' },
      createFacade: () => ({
        loginProviders: () => [
          {
            providerId: 'anthropic',
            name: 'Anthropic',
            methods: [{ method: 'oauth', name: 'OAuth' }],
          },
          {
            providerId: 'openai',
            name: 'OpenAI',
            methods: [{ method: 'api_key', name: 'API key' }],
          },
        ],
        status: async (providerId) => ({
          providerId,
          configured: providerId === 'anthropic',
          ...(providerId === 'anthropic'
            ? { method: 'oauth' as const, label: 'Anthropic OAuth' }
            : {}),
        }),
        login: async () => ({ providerId: 'anthropic', configured: true }),
        logout: async () => {},
      }),
    });
    expect(statuses).toEqual([
      { providerId: 'anthropic', configured: true, method: 'oauth', label: 'Anthropic OAuth' },
    ]);
  });

  it('discovers skills via runtime.skills across runtimes and deduplicates results', async () => {
    const fakeClaude: Pick<Runtime, 'id' | 'skills'> = {
      id: 'claude',
      skills: async () => ({
        kind: 'ok' as const,
        scope: { kind: 'workspace' as const, cwd: '/tmp' },
        observedAt: '2026-12-15T00:00:00Z',
        view: 'discovered' as const,
        partial: false,
        items: [
          { name: 'go-better', description: 'Polish product', scope: 'user' as const },
          { name: 'sharpen', description: 'Deepen task', scope: 'user' as const },
        ],
      }),
    };

    const fakeCodex: Pick<Runtime, 'id' | 'skills'> = {
      id: 'codex',
      skills: async () => ({
        kind: 'ok' as const,
        scope: { kind: 'workspace' as const, cwd: '/tmp' },
        observedAt: '2026-12-15T00:00:00Z',
        view: 'discovered' as const,
        partial: false,
        items: [
          { name: 'sharpen', description: 'Duplicate', scope: 'user' as const },
          { name: 'reframe', description: 'Expert terminology', scope: 'project' as const },
        ],
      }),
    };

    const fakeUnsupported: Pick<Runtime, 'id' | 'skills'> = {
      id: 'devin',
      skills: async () => ({
        kind: 'unsupported' as const,
        code: 'native_query_unavailable' as const,
        reason: 'unsupported',
      }),
    };

    const discovered = await discoverRuntimeSkills(
      [
        { runtime: fakeClaude, installation: stubInstall },
        { runtime: fakeCodex, installation: stubInstall },
        { runtime: fakeUnsupported, installation: stubInstall },
      ],
      { cwd: '/tmp', timeoutMs: 2_000 },
    );

    expect(discovered.names).toEqual(['go-better', 'reframe', 'sharpen']);
    expect(discovered.entries).toHaveLength(3);
  });

  it('records oar-voyage/3 JSONL trajectories via openVoyage during runOarWorker', async () => {
    const dir = makeTempDir('s248-voyage-');
    const voyagePath = join(dir, 'run.voyage.jsonl');
    let emitRaw: ((record: RawEvent) => void) | undefined;

    const fakeSession: OarRuntimeSession = {
      id: 'rt-voyage-1',
      rawEvents(observer) {
        emitRaw = observer;
        return () => {
          emitRaw = undefined;
        };
      },
      async prompt() {
        const rawFrame: RawEvent = {
          sessionId: 'rt-voyage-1',
          agentPath: [],
          seq: 0,
          receivedAt: 1_797_066_000_000,
          kind: 'frame',
          body: {
            type: 'fake/frame',
            native: { ok: true },
            events: [
              { kind: 'text_delta', text: 'hello voyage', messageId: 'm-1' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        };
        emitRaw?.(rawFrame);
        return { kind: 'accepted' };
      },
      async deliver() {
        return { landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } };
      },
      async abort() {
        return { kind: 'accepted' };
      },
      async dispose() {},
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-voyage-1',
        runEpoch: 1,
        runtime: 'claude',
        cwd: dir,
        prompt: 'say hello',
      },
      {
        createClient: () => ({
          probeInstallation: async () => stubInstall,
          openSession: async () => fakeSession,
        }),
        append: async () => ({
          sessionId: 'sess-voyage-1',
          runEpoch: 1,
          accepted: 1,
          duplicates: 0,
          lastGlobalSeq: 1,
        }),
        reportStatus: async () => {},
        voyagePath,
      },
    );

    expect(result.status).toBe('completed');
    expect(existsSync(voyagePath)).toBe(true);
    const lines = readFileSync(voyagePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]?.kind).toBe('header');
    expect(lines[0]?.format).toBe('oar-voyage/3');
    expect(lines[0]?.sessionId).toBe('sess-voyage-1');
    expect(lines.some((line) => line.kind === 'record')).toBe(true);
    expect(lines[lines.length - 1]?.kind).toBe('end');
  });
});
