import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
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
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createRuntimeEnvResolver } from '../src/oar-runtime-env.js';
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

  async prompt(input: string): Promise<ControlOutcome> {
    const request = this.request('prompt-1', 'toRuntime', { kind: 'prompt', input });
    const response = this.respond(request.id, { kind: 'accepted' });
    this.frame([
      { kind: 'text_delta', text: 'ok', messageId: 'msg-1' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const outcome = await this.prompt(input);
    return {
      landed: 'prompted',
      inputId: options?.inputId ?? 'deliver-1',
      result: outcome,
    };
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

describe('OAR worker runtime env & per-account Claude homes', () => {
  test('claude worker gets 0700 per-account CLAUDE_CONFIG_DIR and in-process token without touching host ~/.claude', async () => {
    const cairnHome = createTempDir('cairn-home-');
    const fakeUserHome = createTempDir('fake-user-home-');
    const hostClaudeDir = join(fakeUserHome, '.claude');
    mkdirSync(hostClaudeDir, { recursive: true });
    writeFileSync(join(hostClaudeDir, 'credentials.json'), '{"host":true}\n', 'utf8');

    const capturedOptions: SessionOptions[] = [];
    const seenRuntimes: Array<HarnessRuntime | undefined> = [];
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_installation, options) => {
        capturedOptions.push(options);
        return new FakeOarSession();
      },
    };
    const fetchCredential = vi.fn(async () => ({
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
    }));
    const { append, reportStatus } = makeCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-claude-1',
        runEpoch: 1,
        runtime: 'claude',
        accountId: 'acct-1',
        prompt: 'Run task',
        cwd: '/tmp/project',
      },
      {
        createClient: (rt) => {
          seenRuntimes.push(rt);
          return client;
        },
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
    expect(seenRuntimes).toEqual(['claude']);
    expect(fetchCredential).toHaveBeenCalledWith({ sessionId: 'sess-claude-1', runEpoch: 1 });
    expect(capturedOptions).toHaveLength(1);
    const env = capturedOptions[0]?.env;
    const expectedConfigDir = join(cairnHome, 'homes', 'accounts', 'claude', 'acct-1', 'claude');
    expect(env?.CLAUDE_CONFIG_DIR).toBe(expectedConfigDir);
    expect(env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok');
    expect(statSync(expectedConfigDir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(expectedConfigDir, 'credentials.json'))).toBe(false);
    expect(existsSync(join(hostClaudeDir, 'credentials.json'))).toBe(true);
  });

  test('resume with a new resolver instance keeps affinity to the original accountId', async () => {
    const cairnHome = createTempDir('cairn-home-affinity-');
    const fakeUserHome = createTempDir('fake-user-home-affinity-');

    const resolver1 = createRuntimeEnvResolver({
      home: cairnHome,
      userHome: fakeUserHome,
      fetchCredential: async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-1' } }),
    });
    const first = await resolver1({
      runtime: 'claude',
      accountId: 'acct-1',
      sessionId: 'sess-affinity-1',
      runEpoch: 1,
    });

    const resolver2 = createRuntimeEnvResolver({
      home: cairnHome,
      userHome: fakeUserHome,
      fetchCredential: async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-1' } }),
    });
    const resumed = await resolver2({
      runtime: 'claude',
      accountId: 'acct-2',
      sessionId: 'sess-affinity-1',
      runEpoch: 2,
    });

    const expectedConfigDir = join(cairnHome, 'homes', 'accounts', 'claude', 'acct-1', 'claude');
    expect(first.CLAUDE_CONFIG_DIR).toBe(expectedConfigDir);
    expect(resumed.CLAUDE_CONFIG_DIR).toBe(expectedConfigDir);
  });

  test('claude worker dispatched without an accountId fails the session and never opens a runtime session', async () => {
    const cairnHome = createTempDir('cairn-home-missing-acct-');
    const fakeUserHome = createTempDir('fake-user-home-missing-acct-');
    const openSession = vi.fn(async () => new FakeOarSession());
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession,
    };
    const { append, reportStatus, statuses } = makeCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-claude-no-acct',
        runEpoch: 1,
        runtime: 'claude',
        prompt: 'Run task',
        cwd: '/tmp/project',
      },
      {
        createClient: () => client,
        append,
        reportStatus,
        resolveRuntimeEnv: createRuntimeEnvResolver({
          home: cairnHome,
          userHome: fakeUserHome,
          fetchCredential: async () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' } }),
        }),
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('claude worker dispatched without an accountId');
    expect(openSession).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toMatchObject({
      sessionId: 'sess-claude-no-acct',
      status: 'failed',
    });
  });

  test('antigravity worker gets empty runtime env and does not fetch credentials', async () => {
    const cairnHome = createTempDir('cairn-home-agy-');
    const fakeUserHome = createTempDir('fake-user-home-agy-');
    const capturedOptions: SessionOptions[] = [];
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_installation, options) => {
        capturedOptions.push(options);
        return new FakeOarSession();
      },
    };
    const fetchCredential = vi.fn(async () => ({ env: {} }));
    const { append, reportStatus } = makeCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-agy-1',
        runEpoch: 1,
        runtime: 'antigravity',
        prompt: 'Run task',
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
    expect(capturedOptions[0]?.env?.CLAUDE_CONFIG_DIR ?? null).toBeNull();
    expect(capturedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });
});
