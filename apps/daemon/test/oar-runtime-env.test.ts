import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  Frame,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
  SessionOptions,
} from '@botiverse/oar';
import type {
  HarnessRuntime,
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/runtime/oar/worker-adapter.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/claude',
  version: '1.0.0',
};

class FakeOarSession implements OarRuntimeSession {
  readonly id = 'native-env-1';
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(_input: string): Promise<ControlOutcome> {
    const request = this.request('prompt-1', 'toRuntime', { kind: 'prompt', input: _input });
    const response = this.respond(request.id, { kind: 'accepted' });
    this.frame([
      { kind: 'text_delta', text: 'ok', messageId: 'msg-1' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const outcome = await this.prompt(input);
    return { landed: 'prompted', inputId: options?.inputId ?? 'deliver-1', result: outcome };
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.request('abort-1', 'toRuntime', { kind: 'abort' });
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {}

  private request(id: string, direction: 'toRuntime' | 'toApp', body: RequestBody): RequestRecord {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'request',
      id,
      direction,
      body,
    });
  }
  private respond(requestId: string, body: ResponseRecord['body']): ResponseRecord {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'response',
      requestId,
      body,
    });
  }
  private frame(events: Frame['body']['events']): Frame {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'frame',
      body: { type: 'fake/frame', native: { fake: true }, events },
    });
  }
  private emit<T extends RawEvent>(record: T): T {
    this.observer?.(record);
    return record;
  }
}

function makeCallbacks() {
  let lastGlobalSeq = 0;
  const append = vi.fn(async (input: StreamAppendRequest): Promise<StreamAppendResponse> => {
    lastGlobalSeq += input.records.length;
    return {
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: input.records.length,
      duplicates: 0,
      lastGlobalSeq,
    };
  });
  const statuses: MachineOarSessionStatusBody[] = [];
  const reportStatus = vi.fn(async (input: MachineOarSessionStatusBody) => {
    statuses.push(input);
  });
  return { append, reportStatus, statuses };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});
function createTempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

describe('OAR worker direct host runtime env (s99)', () => {
  test('non-pi OAR runtimes run directly in the host environment without CLAUDE_CONFIG_DIR/CODEX_HOME isolation or credential fetch', async () => {
    const cairnHome = createTempDir('cairn-home-');
    const fakeUserHome = createTempDir('fake-user-home-');
    const hostClaudeDir = join(fakeUserHome, '.claude');
    mkdirSync(hostClaudeDir, { recursive: true });
    writeFileSync(join(hostClaudeDir, 'credentials.json'), '{"host":true}\n', 'utf8');

    const runtimes: HarnessRuntime[] = ['claude', 'codex', 'antigravity', 'devin'];
    for (const runtime of runtimes) {
      const capturedOptions: SessionOptions[] = [];
      const client: OarRuntimeClient = {
        probeInstallation: async () => INSTALLATION,
        openSession: async (_installation, options) => {
          capturedOptions.push(options);
          return new FakeOarSession();
        },
      };
      const fetchCredential = vi.fn(async () => ({
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'should-never-be-fetched' },
      }));
      const { append, reportStatus } = makeCallbacks();

      const result = await runOarWorkerSession(
        {
          sessionId: `sess-${runtime}-1`,
          runEpoch: 1,
          runtime,
          prompt: 'Run task on host environment',
          cwd: '/tmp/project',
        },
        {
          createClient: () => client,
          append,
          reportStatus,
          resolveRuntimeEnv: createRuntimeEnvResolver({
            home: cairnHome,
            userHome: fakeUserHome,
            fetchCredential,
          }),
          retryBaseMs: 0,
          retryMaxMs: 0,
          sleep: async () => {},
        },
      );

      expect(result.status).toBe('completed');
      expect(fetchCredential).not.toHaveBeenCalled();
      expect(capturedOptions[0]?.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(capturedOptions[0]?.env?.CODEX_HOME).toBeUndefined();
      if (runtime === 'claude') {
        expect(capturedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('');
      } else {
        expect(capturedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      }
    }

    expect(existsSync(join(cairnHome, 'homes', 'accounts'))).toBe(false);
  });

  test('pi runtime fetches credential, materializes session-scoped pi agent dir on runner, and preserves explicit grant', async () => {
    const home = createTempDir('cairn-home-');
    const userHome = createTempDir('user-home-');
    const runnerPi = join(home, 'homes', 'pi');
    mkdirSync(runnerPi, { recursive: true });
    writeFileSync(
      join(runnerPi, 'models.json'),
      JSON.stringify({
        providers: {
          'local-runner': {
            baseUrl: 'http://127.0.0.1:9999/v1',
            api: 'openai-completions',
            models: [],
          },
        },
      }),
    );
    writeFileSync(
      join(runnerPi, 'auth.json'),
      JSON.stringify({
        'local-runner': { type: 'api_key', key: 'local-key' },
        'oauth-prov': { type: 'oauth', access: 'tok' },
      }),
    );
    const userPi = join(userHome, '.pi', 'agent');
    mkdirSync(userPi, { recursive: true });
    writeFileSync(
      join(userPi, 'models.json'),
      JSON.stringify({
        providers: {
          'user-prov': { baseUrl: 'https://example.com/v1', api: 'openai-completions', models: [] },
        },
      }),
    );
    writeFileSync(
      join(userPi, 'auth.json'),
      JSON.stringify({
        'user-prov': { type: 'api_key', key: 'user-key' },
        'keep-oauth': { type: 'oauth', refresh: 'r' },
      }),
    );

    const fetchCredential = vi.fn(async () => ({
      env: {},
      piAgent: {
        allowedProviderIds: ['anthropic-ultra', 'local-relay'],
        providers: {
          'anthropic-ultra': {
            baseUrl: 'https://api.anthropic.com',
            api: 'anthropic-messages',
            apiKey: 'sk-db',
            models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
          },
          'local-relay': {
            baseUrl: 'http://127.0.0.1:9999/v1',
            api: 'openai-completions',
            models: [],
          },
        },
        auth: { 'anthropic-ultra': { type: 'api_key' as const, key: 'sk-db' } },
      },
    }));

    const resolve = createRuntimeEnvResolver({ home, userHome, fetchCredential });
    const env = await resolve({
      runtime: 'pi',
      accountId: undefined,
      sessionId: 'sess-1',
      runEpoch: 3,
      dispatchedEnv: {
        OAR_PI_AGENT_DIR: '/server/linux/path',
        PI_CODING_AGENT_DIR: '/server/linux/path',
      },
    });

    expect(fetchCredential).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      runEpoch: 3,
      requestId: 'cred-sess-1-3',
    });
    const agentDir = join(home, 'pi-agent', 'sess-1');
    expect(env.PI_CODING_AGENT_DIR).toBe(agentDir);
    expect(env.OAR_PI_AGENT_DIR).toBe(agentDir);
    expect(env.NO_PROXY).toContain('127.0.0.1');
    expect(statSync(agentDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(agentDir, 'models.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(agentDir, 'auth.json')).mode & 0o777).toBe(0o600);

    const models = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')) as {
      providers: Record<string, { apiKey?: string }>;
    };
    expect(models.providers['anthropic-ultra']?.apiKey).toBe('sk-db');
    expect(models.providers['local-relay']).toBeDefined();
    expect(models.providers['local-runner']).toBeUndefined();

    const auth = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8')) as Record<
      string,
      { type: string; key?: string; access?: string; refresh?: string }
    >;
    expect(auth['anthropic-ultra']).toEqual({ type: 'api_key', key: 'sk-db' });
    expect(auth['oauth-prov']).toBeUndefined();
    expect(auth['keep-oauth']).toBeUndefined();
    expect(auth['local-runner']).toBeUndefined();
    expect(auth['user-prov']).toBeUndefined();

    // explicit user env secret grant: preserve
    const fetchCredential2 = vi.fn(async () => ({
      env: {},
      piAgent: { allowedProviderIds: [], providers: {}, auth: {} },
    }));
    const resolve2 = createRuntimeEnvResolver({
      home,
      userHome,
      fetchCredential: fetchCredential2,
    });
    const env2 = await resolve2({
      runtime: 'pi',
      accountId: undefined,
      sessionId: 'sess-grant',
      runEpoch: 1,
      dispatchedEnv: {
        PI_CODING_AGENT_DIR: '/custom/grant/pi-dir',
        OAR_PI_AGENT_DIR: '/server/materialized/pi-dir',
      },
    });
    expect(fetchCredential2).not.toHaveBeenCalled();
    expect(env2).toEqual({});
  });
});
