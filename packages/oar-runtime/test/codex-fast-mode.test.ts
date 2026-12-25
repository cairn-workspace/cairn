import type { Frame, SessionOptions } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import {
  mapOarRawEvent,
  oarWorkerSessionOptions,
  probeManagedRuntime,
  runOarWorkerSession,
} from '../src/index.js';

describe('Codex fast mode (service_tier: fast) in oar-runtime', () => {
  test('oarWorkerSessionOptions forwards serviceTier, serviceTierFallback, and fastMode flag', () => {
    const base = oarWorkerSessionOptions({ cwd: '/tmp/wt', runtime: 'codex' }, undefined);
    expect('serviceTier' in base).toBe(false);
    expect('serviceTierFallback' in base).toBe(false);

    const explicit = oarWorkerSessionOptions(
      {
        cwd: '/tmp/wt',
        runtime: 'codex',
        model: 'gpt-6.1-sol',
        serviceTier: 'fast',
        serviceTierFallback: 'default',
      },
      undefined,
    );
    expect(explicit.serviceTier).toBe('fast');
    expect(explicit.serviceTierFallback).toBe('default');

    const viaFlagOn = oarWorkerSessionOptions(
      { cwd: '/tmp/wt', runtime: 'codex', model: 'gpt-6.1-sol', fastMode: true },
      undefined,
    );
    expect(viaFlagOn.serviceTier).toBe('fast');

    const viaFlagOff = oarWorkerSessionOptions(
      { cwd: '/tmp/wt', runtime: 'codex', model: 'gpt-6.1-sol', fastMode: false },
      undefined,
    );
    expect(viaFlagOff.serviceTier).toBe('default');

    const explicitWins = oarWorkerSessionOptions(
      {
        cwd: '/tmp/wt',
        runtime: 'codex',
        serviceTier: 'priority',
        fastMode: false,
      },
      undefined,
    );
    expect(explicitWins.serviceTier).toBe('priority');
  });

  test('mapOarRawEvent records service_tier runtime events with normalized fastMode state', () => {
    const makeFrame = (serviceTier: string): Frame => ({
      kind: 'frame',
      seq: 7,
      sessionId: 'codex-thread-1',
      agentPath: [],
      receivedAt: 1_700_000_000_000,
      body: {
        type: 'thread/start',
        native: { serviceTier },
        events: [{ kind: 'service_tier', serviceTier }],
      },
    });

    const fastParts = mapOarRawEvent(makeFrame('fast'));
    expect(fastParts).toEqual([
      {
        at: 1_700_000_000_000,
        kind: 'lifecycle',
        payload: {
          sourceSeq: 7,
          runtimeSessionId: 'codex-thread-1',
          agentPath: [],
          event: 'service_tier',
          frameType: 'thread/start',
          serviceTier: 'fast',
          fastMode: true,
        },
      },
    ]);

    const defaultParts = mapOarRawEvent(makeFrame('default'));
    expect(defaultParts[0]?.payload).toMatchObject({
      event: 'service_tier',
      serviceTier: 'default',
      fastMode: false,
    });
  });

  test('probeManagedRuntime attaches supportsFastMode for fast-capable Codex models', async () => {
    const fakeRuntime = {
      id: 'codex',
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/usr/local/bin/codex',
        version: '0.166.0',
      }),
      authStatus: async () => ({ kind: 'logged_in' as const, account: { email: 'a@b.c' } }),
      listModels: async () => ({
        kind: 'ok' as const,
        models: [
          { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', serviceTiers: ['fast', 'flex'] },
          { id: 'gpt-5.6-terra', displayName: 'GPT-5.6 Terra' },
          { id: 'gpt-5.2', displayName: 'GPT-5.2' },
        ],
      }),
    };
    const entry = await probeManagedRuntime('codex', {
      includeModels: true,
      runtimes: { codex: fakeRuntime as never },
      now: () => 42,
    });
    expect(entry.models).toEqual([
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', supportsFastMode: true },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', supportsFastMode: true },
      { id: 'gpt-5.2', name: 'GPT-5.2' },
    ]);
  });

  test('runOarWorkerSession passes serviceTier to openSession and records service_tier_configured lifecycle event', async () => {
    const capturedOpenOptions: SessionOptions[] = [];
    const appended: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let notifyRaw: ((record: Frame) => void) | undefined;

    await runOarWorkerSession(
      {
        sessionId: 'sess-fast-1',
        runtime: 'codex',
        runEpoch: 1,
        prompt: 'hello',
        cwd: '/tmp/wt',
        model: 'gpt-6.1-sol',
        serviceTier: 'fast',
      },
      {
        append: async (req) => {
          for (const rec of req.records) {
            appended.push({
              kind: rec.kind,
              payload: rec.payload as Record<string, unknown>,
            });
          }
          return {
            sessionId: req.sessionId,
            runEpoch: req.runEpoch,
            accepted: req.records.length,
            duplicates: 0,
            lastGlobalSeq: req.records.length,
          };
        },
        reportStatus: async () => ({}),
        createClient: () => ({
          probeInstallation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/codex',
            version: '0.166.0',
          }),
          openSession: async (_inst, options) => {
            capturedOpenOptions.push(options);
            return {
              id: 'codex-native-1',
              rawEvents: (observer) => {
                notifyRaw = observer as (record: Frame) => void;
                return () => {};
              },
              prompt: async () => {
                notifyRaw?.({
                  kind: 'frame',
                  seq: 1,
                  sessionId: 'codex-native-1',
                  agentPath: [],
                  receivedAt: Date.now(),
                  body: {
                    type: 'turn/completed',
                    native: {},
                    events: [
                      { kind: 'service_tier', serviceTier: 'fast' },
                      { kind: 'turn_ended', outcome: { kind: 'completed' } },
                    ],
                  },
                });
                return { kind: 'accepted' };
              },
              deliver: async () => ({
                landed: 'prompted',
                inputId: 'i-1',
                result: { kind: 'accepted' },
              }),
              abort: async () => ({ kind: 'accepted' }),
              dispose: async () => {},
            };
          },
        }),
      },
    );

    expect(capturedOpenOptions).toHaveLength(1);
    expect(capturedOpenOptions[0]?.serviceTier).toBe('fast');
    expect(
      appended.find((r) => r.kind === 'lifecycle' && r.payload.event === 'service_tier_configured')
        ?.payload,
    ).toMatchObject({
      event: 'service_tier_configured',
      serviceTier: 'fast',
      fastMode: true,
      model: 'gpt-6.1-sol',
    });
    expect(
      appended.find((r) => r.kind === 'lifecycle' && r.payload.event === 'service_tier')?.payload,
    ).toMatchObject({
      event: 'service_tier',
      serviceTier: 'fast',
      fastMode: true,
    });
  });
});
