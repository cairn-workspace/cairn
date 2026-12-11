import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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

describe('OAR worker direct host runtime env (s99)', () => {
  test('every OAR runtime runs directly in the host environment without CLAUDE_CONFIG_DIR/CODEX_HOME isolation or credential fetch', async () => {
    const cairnHome = createTempDir('cairn-home-');
    const fakeUserHome = createTempDir('fake-user-home-');
    const hostClaudeDir = join(fakeUserHome, '.claude');
    mkdirSync(hostClaudeDir, { recursive: true });
    writeFileSync(join(hostClaudeDir, 'credentials.json'), '{"host":true}\n', 'utf8');

    const runtimes: HarnessRuntime[] = ['claude', 'codex', 'antigravity', 'devin', 'pi'];
    for (const runtime of runtimes) {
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
      expect(seenRuntimes).toEqual([runtime]);
      expect(fetchCredential).not.toHaveBeenCalled();
      expect(capturedOptions).toHaveLength(1);
      expect(capturedOptions[0]?.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(capturedOptions[0]?.env?.CODEX_HOME).toBeUndefined();
      expect(capturedOptions[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(capturedOptions[0]?.userConfiguration).toBeUndefined();
    }

    expect(existsSync(join(cairnHome, 'homes', 'accounts'))).toBe(false);
    expect(existsSync(join(hostClaudeDir, 'credentials.json'))).toBe(true);
  });
});
