import { existsSync } from 'node:fs';
import {
  type AvailableInstallation,
  type RawEvent,
  type SessionOptions,
  UnsupportedOptionError,
} from '@botiverse/oar';
import type { OarRuntimeClient, OarRuntimeSession } from '@cairn/oar-runtime';
import type { HarnessRuntime } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { checkModelOnce, MODEL_CHECK_PROMPT } from '../src/runtime/oar/model-check.js';

const INSTALLED: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/codebuddy',
  version: '2.190.0',
};

type TurnOutcome = Extract<
  Extract<RawEvent, { kind: 'frame' }>['body']['events'][number],
  { kind: 'turn_ended' }
>['outcome'];

function runtimeEnding(outcome: TurnOutcome | 'never', refuses?: keyof SessionOptions) {
  const opened: { runtime?: HarnessRuntime; options?: SessionOptions; prompts: string[] } = {
    prompts: [],
  };
  let disposed = false;
  const client = (runtime: HarnessRuntime): OarRuntimeClient => ({
    probeInstallation: async () => INSTALLED,
    openSession: async (_installation, options) => {
      if (refuses !== undefined && refuses in options) {
        throw new UnsupportedOptionError(refuses, `${runtime} does not support ${refuses}`);
      }
      opened.runtime = runtime;
      opened.options = options;
      let observer: ((record: RawEvent) => void) | undefined;
      return {
        id: 'check-1',
        rawEvents: (next: (record: RawEvent) => void) => {
          observer = next;
          return () => {
            observer = undefined;
          };
        },
        prompt: async (input: string) => {
          opened.prompts.push(input);
          if (outcome !== 'never') {
            queueMicrotask(() =>
              observer?.({
                kind: 'frame',
                sessionId: 'check-1',
                seq: 0,
                receivedAt: 1,
                agentPath: [],
                body: { type: 'fake/frame', native: {}, events: [{ kind: 'turn_ended', outcome }] },
              }),
            );
          }
          return { kind: 'accepted' as const };
        },
        dispose: async () => {
          disposed = true;
        },
      } as OarRuntimeSession;
    },
  });
  return { client, opened, disposed: () => disposed };
}

describe('a subscription model test runs one real turn on the runner', () => {
  test('a completed turn is ok; the turn ran the vendor runtime, the model and the account env in a throwaway folder', async () => {
    const runtime = runtimeEnding({ kind: 'completed' });
    const envFor: (string | undefined)[] = [];
    const result = await checkModelOnce(
      {
        createClient: runtime.client,
        resolveRuntimeEnv: async ({ accountId }) => {
          envFor.push(accountId);
          return { CODEBUDDY_TOKEN: 'from-account' };
        },
      },
      { vendor: 'codebuddy', model: 'hy4flash', accountId: 'acct-cb' },
    );
    expect(result).toMatchObject({ status: 'ok' });
    expect(runtime.opened.runtime).toBe('codebuddy');
    expect(runtime.opened.options?.model).toBe('hy4flash');
    expect(runtime.opened.options?.env).toMatchObject({ CODEBUDDY_TOKEN: 'from-account' });
    expect(envFor).toEqual(['acct-cb']);
    expect(runtime.opened.prompts).toEqual([MODEL_CHECK_PROMPT]);
    expect(existsSync(runtime.opened.options?.cwd ?? '')).toBe(false);
    expect(runtime.disposed()).toBe(true);
  });

  test('a runtime that refuses an optional worker option, as CodeBuddy refuses ending a turn’s processes, still runs the check', async () => {
    const runtime = runtimeEnding({ kind: 'completed' }, 'endTurnProcessesOnAbort');
    expect(
      await checkModelOnce(
        { createClient: runtime.client },
        { vendor: 'codebuddy', model: 'hy4flash-free' },
      ),
    ).toMatchObject({ status: 'ok' });
    expect(runtime.opened.options).not.toHaveProperty('endTurnProcessesOnAbort');
  });

  test('Doubao runs through its ACP agent', async () => {
    const runtime = runtimeEnding({ kind: 'completed' });
    await checkModelOnce({ createClient: runtime.client }, { vendor: 'doubao', model: 'seed-2' });
    expect(runtime.opened.runtime).toBe('acp');
    expect(runtime.opened.options?.model).toBe('doubao/seed-2');
  });

  test('a failed turn reports what went wrong', async () => {
    const runtime = runtimeEnding({
      kind: 'failed',
      failure: 'model_unavailable',
      reason: 'model not enabled for this plan',
    } as TurnOutcome);
    expect(
      await checkModelOnce({ createClient: runtime.client }, { vendor: 'codex', model: 'gpt-x' }),
    ).toMatchObject({
      status: 'failed',
      failure: 'not-found',
      detail: 'model not enabled for this plan',
    });
    const unknownModel = runtimeEnding({
      kind: 'failed',
      failure: 'invalid_request',
      reason: '400 model [no-such-model] service info not found',
    } as TurnOutcome);
    expect(
      await checkModelOnce(
        { createClient: unknownModel.client },
        { vendor: 'codebuddy', model: 'no-such-model' },
      ),
    ).toMatchObject({ status: 'failed', failure: 'not-found' });
    const quota = runtimeEnding({
      kind: 'failed',
      failure: 'quota',
      reason: 'limit',
    } as TurnOutcome);
    expect(
      await checkModelOnce({ createClient: quota.client }, { vendor: 'codex', model: 'gpt-x' }),
    ).toMatchObject({ status: 'failed', failure: 'rate-limit' });
  });

  test('no answer in time is a timeout, and the session still closes', async () => {
    const runtime = runtimeEnding('never');
    expect(
      await checkModelOnce(
        { createClient: runtime.client, timeoutMs: 20 },
        { vendor: 'claude', model: 'claude-haiku-5-5' },
      ),
    ).toMatchObject({ status: 'failed', failure: 'timeout' });
    expect(runtime.disposed()).toBe(true);
  });

  test('a runtime the runner does not have installed, or a server-only vendor, never opens a session', async () => {
    const missing: OarRuntimeClient = {
      probeInstallation: async () => ({ kind: 'missing' }) as never,
      openSession: async () => {
        throw new Error('opened');
      },
    };
    expect(
      await checkModelOnce({ createClient: () => missing }, { vendor: 'claude', model: 'm' }),
    ).toMatchObject({ status: 'failed', failure: 'network' });
    expect(
      await checkModelOnce({ createClient: () => missing }, { vendor: 'xai', model: 'grok' }),
    ).toMatchObject({ status: 'failed', failure: 'invalid' });
  });

  test('times out and cleans up session and temp cwd when opened.prompt() hangs', async () => {
    const runtime = runtimeEnding('never');
    let observedCwd: string | undefined;
    const result = await checkModelOnce(
      {
        timeoutMs: 30,
        createClient: (r) => {
          const base = runtime.client(r);
          return {
            ...base,
            openSession: async (installation, options) => {
              observedCwd = options.cwd;
              const s = await base.openSession(installation, options);
              return { ...s, prompt: () => new Promise(() => {}) };
            },
          };
        },
      },
      { vendor: 'codex', model: 'gpt-5' },
    );
    expect(result).toMatchObject({ status: 'failed', failure: 'timeout' });
    expect(runtime.disposed()).toBe(true);
    expect(observedCwd).toBeDefined();
    expect(observedCwd !== undefined && existsSync(observedCwd)).toBe(false);
  });

  test('times out, removes temp cwd, and disposes late-resolved session when openSession() hangs', async () => {
    const runtime = runtimeEnding('never');
    let observedCwd: string | undefined;
    let releaseOpen: (() => Promise<void>) | undefined;
    const result = await checkModelOnce(
      {
        timeoutMs: 30,
        createClient: (r) => {
          const base = runtime.client(r);
          return {
            ...base,
            openSession: (installation, options) => {
              observedCwd = options.cwd;
              return new Promise((resolve) => {
                releaseOpen = async () => {
                  resolve(await base.openSession(installation, options));
                };
              });
            },
          };
        },
      },
      { vendor: 'codex', model: 'gpt-5' },
    );
    expect(result).toMatchObject({ status: 'failed', failure: 'timeout' });
    expect(observedCwd).toBeDefined();
    expect(observedCwd !== undefined && existsSync(observedCwd)).toBe(false);
    await releaseOpen?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(runtime.disposed()).toBe(true);
  });
});
