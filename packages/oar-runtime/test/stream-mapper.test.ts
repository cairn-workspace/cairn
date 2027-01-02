import type { Frame, RequestRecord, ResponseRecord, TurnOutcome } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { classifyOarFailureClass, mapOarRawEvent } from '../src/engine/stream-mapper.js';

describe('classifyOarFailureClass', () => {
  test('prefers known concrete explicit failure classes and ignores unknown ones', () => {
    expect(classifyOarFailureClass({ failure: '  auth  ', reason: 'overloaded' })).toBe('auth');
    expect(classifyOarFailureClass({ failure: 'not_a_real_class', reason: '429 rate limit' })).toBe(
      'rate_limited',
    );
  });

  test('does not throw when failure is null or undefined and falls back through reason, event, and code', () => {
    expect(classifyOarFailureClass({ failure: null, reason: 'insufficient credits' })).toBe(
      'billing',
    );
    expect(classifyOarFailureClass({ failure: undefined, reason: '   ', event: 'exited' })).toBe(
      'runtime_exited',
    );
    expect(classifyOarFailureClass({ event: 'opening_timeout' })).toBe('runtime_exited');
    expect(classifyOarFailureClass({ code: 'runtime_exit' })).toBe('runtime_exited');
    expect(classifyOarFailureClass({ code: 'runtime_exited' })).toBe('runtime_exited');
    expect(classifyOarFailureClass({ event: 'runner_refused', code: 400 })).toBe('invalid_request');
    expect(classifyOarFailureClass({ reason: 'unclassified mystery' })).toBe('unknown');
    expect(classifyOarFailureClass({})).toBe('unknown');
  });
});

describe('OAR usage frames that carry the request token counts', () => {
  const usageFrame = (usage: unknown): Frame => ({
    sessionId: 'cb-1',
    agentPath: [],
    seq: 30,
    receivedAt: 2_000,
    kind: 'frame',
    body: {
      type: 'session/update',
      native: {
        sessionId: 'cb-1',
        update: {
          sessionUpdate: 'usage_update',
          used: 25_378,
          size: 960_000,
          _meta: { usage },
        },
      },
      events: [
        {
          kind: 'usage',
          usage: { context: { tokens: 25_378, contextWindow: 960_000, percent: 3 } },
        },
      ],
    },
  });

  test('a CodeBuddy request reports its uncached input, output and cache hit beside the context', () => {
    const [part] = mapOarRawEvent(
      usageFrame({
        prompt_tokens: 24_665,
        completion_tokens: 36,
        total_tokens: 24_701,
        prompt_cache_hit_tokens: 24_576,
        prompt_cache_miss_tokens: 89,
        cache_read_input_tokens: 0,
        prompt_cache_write_tokens: 0,
      }),
    );
    expect(part).toMatchObject({
      kind: 'usage',
      payload: {
        usage: {
          context: { tokens: 25_378, contextWindow: 960_000, percent: 3 },
          input: 89,
          output: 36,
          cacheRead: 24_576,
          cacheWrite: 0,
        },
      },
    });
  });

  test('a usage frame without request token counts keeps only the context', () => {
    const [part] = mapOarRawEvent(usageFrame(undefined));
    expect(mapOarRawEvent(usageFrame(undefined))[0]).toMatchObject({ kind: 'usage' });
    expect((part as { payload: { usage: unknown } }).payload.usage).toEqual({
      context: { tokens: 25_378, contextWindow: 960_000, percent: 3 },
    });
  });
});

describe('OAR stream event normalization', () => {
  test('maps raw runtime frame events, spanId, elided empty frames, input_dropped, and failed turn_ended', () => {
    const unknownFailedOutcome = { kind: 'failed', reason: '401 unauthorized' } as TurnOutcome;
    const frame: Frame = {
      sessionId: 'native-1',
      agentPath: ['root'],
      seq: 7,
      receivedAt: 1_007,
      spanId: 'span-42',
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [
          { kind: 'user_message', input: 'Inspect', evidence: 'acknowledged' },
          { kind: 'text_delta', text: 'hello', messageId: 'message-1' },
          { kind: 'reasoning', content: { kind: 'text', text: 'thinking' } },
          { kind: 'tool_call_started', callId: 'call-1', tool: 'shell', input: 'ls' },
          { kind: 'tool_call_input', callId: 'call-1', input: 'ls -la' },
          { kind: 'tool_call_input_delta', callId: 'call-1', delta: '-la' },
          { kind: 'tool_call_progress', callId: 'call-1', output: 'running' },
          { kind: 'tool_call_ended', callId: 'call-1', result: 'ok', exitCode: 0 },
          { kind: 'usage', usage: { tokens: { input: 3, output: 2 } } },
          {
            kind: 'turn_ended',
            outcome: { kind: 'failed', failure: 'quota', reason: 'upstream said no' },
          },
          { kind: 'turn_ended', outcome: unknownFailedOutcome },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
          { kind: 'input_dropped', reason: 'turn_interrupted', requestId: 'req-drop-1' },
        ],
      },
    };

    const mapped = mapOarRawEvent(frame);
    expect(mapped.map((part) => part.kind)).toEqual([
      'user',
      'assistant',
      'thinking',
      'tool',
      'tool',
      'tool',
      'tool',
      'tool',
      'usage',
      'error',
      'error',
      'lifecycle',
      'error',
    ]);
    expect(mapped.every((part) => part.at === 1_007)).toBe(true);
    expect(mapped[1]).toMatchObject({
      payload: {
        text: 'hello',
        messageId: 'message-1',
        sourceSeq: 7,
        spanId: 'span-42',
        agentPath: ['root'],
      },
    });
    expect(mapped[9]).toMatchObject({
      kind: 'error',
      payload: { event: 'turn_ended', outcome: 'failed', failure: 'quota' },
    });
    expect(mapped[10]).toMatchObject({
      kind: 'error',
      payload: { event: 'turn_ended', outcome: 'failed', failure: 'auth' },
    });
    expect(mapped[11]).toMatchObject({ payload: { event: 'turn_ended', outcome: 'completed' } });
    expect(mapped[12]).toMatchObject({ kind: 'error', payload: { event: 'input_dropped' } });

    const emptyFrame: Frame = {
      sessionId: 'native-empty',
      agentPath: [],
      seq: 8,
      receivedAt: 1_009,
      kind: 'frame',
      body: {
        type: 'native/raw',
        native: { ok: true },
        elided: true,
        events: [],
      },
    };
    const [rawPart] = mapOarRawEvent(emptyFrame);
    expect(rawPart).toMatchObject({
      kind: 'raw',
      payload: {
        frameType: 'native/raw',
        elided: true,
      },
    });
    expect(rawPart).toBeDefined();
    expect('spanId' in ((rawPart?.payload ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('maps toRuntime and toApp requests across control, question, approval, service, and raw kinds', () => {
    const promptReq: RequestRecord = {
      sessionId: 'native-req',
      agentPath: ['root'],
      seq: 1,
      receivedAt: 1_010,
      kind: 'request',
      id: 'req-prompt',
      direction: 'toRuntime',
      body: {
        kind: 'prompt',
        input: 'fix tests',
        inputId: 'inp-1',
        origin: { kind: 'user' },
      },
    };
    expect(mapOarRawEvent(promptReq)[0]).toMatchObject({
      kind: 'user',
      payload: {
        requestId: 'req-prompt',
        control: 'prompt',
        input: 'fix tests',
        inputId: 'inp-1',
        origin: { kind: 'user' },
      },
    });

    const steerReq: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 2,
      receivedAt: 1_011,
      kind: 'request',
      id: 'req-steer',
      direction: 'toRuntime',
      body: { kind: 'steer', input: 'focus here' },
    };
    const [mappedSteer] = mapOarRawEvent(steerReq);
    const steerPayload = mappedSteer?.payload as Record<string, unknown>;
    expect('inputId' in steerPayload).toBe(false);
    expect('origin' in steerPayload).toBe(false);

    const openReq: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 3,
      receivedAt: 1_012,
      kind: 'request',
      id: 'req-open',
      direction: 'toRuntime',
      body: { kind: 'open', placement: 'isolated' },
    };
    expect(mapOarRawEvent(openReq)[0]).toMatchObject({
      kind: 'lifecycle',
      payload: { event: 'open_requested', requestId: 'req-open', placement: 'isolated' },
    });

    const abortReq: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 4,
      receivedAt: 1_013,
      kind: 'request',
      id: 'req-abort',
      direction: 'toRuntime',
      body: { kind: 'abort' },
    };
    expect(mapOarRawEvent(abortReq)[0]).toMatchObject({
      kind: 'lifecycle',
      payload: { event: 'abort_requested', requestId: 'req-abort', control: 'abort' },
    });

    const toAppControl: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 5,
      receivedAt: 1_014,
      kind: 'request',
      id: 'req-ctrl',
      direction: 'toApp',
      body: { kind: 'abort' },
    };
    expect(mapOarRawEvent(toAppControl)[0]).toMatchObject({
      kind: 'lifecycle',
      payload: { event: 'app_control_request', requestId: 'req-ctrl', control: 'abort' },
    });

    const toAppQuestion: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 6,
      receivedAt: 1_015,
      kind: 'request',
      id: 'req-q',
      direction: 'toApp',
      body: {
        kind: 'native',
        type: 'item/tool/requestUserInput',
        native: {
          questions: [
            {
              id: 'q1',
              header: 'Env',
              question: 'Which env?',
              options: [{ label: 'prod', description: 'Production' }],
            },
          ],
        },
      },
    };
    const [mappedQ] = mapOarRawEvent(toAppQuestion);
    expect(mappedQ).toMatchObject({
      kind: 'question',
      payload: { requestId: 'req-q', text: 'Which env?' },
    });
    expect(((mappedQ?.payload ?? {}) as Record<string, unknown>).prompt).toBeDefined();

    const toAppApproval: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 7,
      receivedAt: 1_016,
      kind: 'request',
      id: 'req-app',
      direction: 'toApp',
      body: { kind: 'native', type: 'session/request_permission', native: { title: 'Run bash' } },
    };
    expect(mapOarRawEvent(toAppApproval)[0]).toMatchObject({
      kind: 'approval',
      payload: { requestId: 'req-app', type: 'session/request_permission' },
    });

    const toAppService: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 8,
      receivedAt: 1_017,
      kind: 'request',
      id: 'req-svc',
      direction: 'toApp',
      body: { kind: 'native', type: 'fs/read_text_file', native: { path: '/tmp/a.txt' } },
    };
    expect(mapOarRawEvent(toAppService)[0]).toMatchObject({
      kind: 'lifecycle',
      payload: { event: 'app_service_request', requestId: 'req-svc' },
    });

    const toAppUnknown: RequestRecord = {
      sessionId: 'native-req',
      agentPath: [],
      seq: 9,
      receivedAt: 1_018,
      kind: 'request',
      id: 'req-unk',
      direction: 'toApp',
      body: { kind: 'native', type: 'custom/unknown', native: { foo: 'bar' } },
    };
    const [mappedUnknown] = mapOarRawEvent(toAppUnknown);
    expect(mappedUnknown?.kind).toBe('raw');
    expect('text' in ((mappedUnknown?.payload ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('maps all response record variants including cleanup, rejected, and exited with reason', () => {
    const base = {
      sessionId: 'native-2',
      agentPath: [] as const,
      seq: 2,
      receivedAt: 1_008,
      kind: 'response' as const,
      requestId: 'req-res-1',
    };
    const responses: ResponseRecord[] = [
      { ...base, body: { kind: 'opened', placement: 'shared' } },
      { ...base, body: { kind: 'cleanup', result: { kind: 'completed' } } },
      { ...base, body: { kind: 'cleanup', result: { kind: 'failed', reason: 'busy' } } },
      {
        ...base,
        body: {
          kind: 'released',
          reason: 'dispose',
          nativeTurnMayContinue: true,
          workStartedAfterCleanupMayContinue: true,
        },
      },
      { ...base, body: { kind: 'accepted' } },
      { ...base, body: { kind: 'rejected', code: 'busy', reason: 'bad request' } },
      { ...base, body: { kind: 'answered', native: { approved: true } } },
      { ...base, body: { kind: 'exited', code: 0 } },
      { ...base, body: { kind: 'exited', code: 1, reason: 'crashed' } },
    ];
    const mapped = responses.flatMap((record) => mapOarRawEvent(record));
    expect(mapped.map((p) => [p.kind, (p.payload as Record<string, unknown>).event])).toEqual([
      ['lifecycle', 'opened'],
      ['lifecycle', 'cleanup'],
      ['error', 'cleanup'],
      ['lifecycle', 'released'],
      ['lifecycle', 'control_accepted'],
      ['error', 'control_rejected'],
      ['lifecycle', 'app_answered'],
      ['lifecycle', 'exited'],
      ['error', 'exited'],
    ]);
    expect(mapped[5]).toMatchObject({ payload: { failure: 'invalid_request' } });
    const exitedZeroPayload = mapped[7]?.payload as Record<string, unknown>;
    expect('failure' in exitedZeroPayload).toBe(false);
    expect('reason' in exitedZeroPayload).toBe(false);
    expect(mapped[8]).toMatchObject({
      kind: 'error',
      payload: { event: 'exited', code: 1, failure: 'runtime_exited', reason: 'crashed' },
    });
  });

  test('marks approval requests as stage answered when hostAnsweredApprovals is false', () => {
    const req: RequestRecord = {
      kind: 'request',
      seq: 11,
      receivedAt: 1011,
      sessionId: 's1',
      agentPath: ['root'],
      id: 'perm-auto-1',
      direction: 'toApp',
      body: {
        kind: 'native',
        type: 'session/request_permission',
        native: {
          toolCall: {
            toolCallId: 'tc-1',
            title: 'Bash',
            kind: 'execute',
            rawInput: { command: 'git diff' },
          },
          options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
          ],
        },
      },
    };
    const autoParts = mapOarRawEvent(req, { hostAnsweredApprovals: false });
    expect(autoParts).toHaveLength(1);
    expect(autoParts[0]).toMatchObject({
      kind: 'approval',
      payload: { requestId: 'perm-auto-1', stage: 'answered' },
    });
    const hostParts = mapOarRawEvent(req, { hostAnsweredApprovals: true });
    expect(hostParts).toHaveLength(1);
    expect((hostParts[0]?.payload as Record<string, unknown> | undefined)?.stage).toBeUndefined();
  });
});
