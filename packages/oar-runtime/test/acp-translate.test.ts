import { describe, expect, it } from 'vitest';
import {
  ACP_SOURCE,
  type AcpPermissionOption,
  acpPermissionRequestView,
  isLooseRecord,
  looseAt,
  mapAcpAbortRequested,
  mapAcpAgentExited,
  mapAcpAgentNotification,
  mapAcpDisposed,
  mapAcpMcpFallback,
  mapAcpPermissionAnswer,
  mapAcpPromptUsage,
  mapAcpQuestion,
  mapAcpSessionOpened,
  mapAcpSessionUpdate,
  mapAcpTurnEnded,
  mapAcpUnsupportedClientMethod,
  selectAcpPermissionOption,
  selectAcpRejectOption,
  stringAt,
} from '../src/harnesses/acp/translate.js';

const BASE = { agentId: 'codex', runtimeSessionId: 'sess-1' } as const;

describe('acp translate record helpers', () => {
  it('validates loose records and extracts typed fields safely', () => {
    expect(isLooseRecord({ a: 1 })).toBe(true);
    expect(isLooseRecord(null)).toBe(false);
    expect(isLooseRecord([])).toBe(false);
    expect(isLooseRecord('x')).toBe(false);

    const rec = { s: 'ok', n: 42, nested: { k: 'v' }, arr: [1] };
    expect(stringAt(rec, 's')).toBe('ok');
    expect(stringAt(rec, 'n')).toBeUndefined();
    expect(stringAt(undefined, 's')).toBeUndefined();
    expect(looseAt(rec, 'nested')).toEqual({ k: 'v' });
    expect(looseAt(rec, 'arr')).toBeUndefined();
    expect(looseAt(undefined, 'nested')).toBeUndefined();
  });
});

describe('acp permission selection and mapping', () => {
  const opts: AcpPermissionOption[] = [
    { optionId: 'r-always', name: 'Never', kind: 'reject_always' },
    { optionId: 'a-once', name: 'Once', kind: 'allow_once' },
    { optionId: 'a-always', name: 'Always', kind: 'allow_always' },
    { optionId: 'r-once', name: 'Deny', kind: 'reject_once' },
  ];

  it('selects permission options according to policy and fallbacks', () => {
    expect(selectAcpPermissionOption(opts, 'allow_once')).toEqual({
      optionId: 'a-once',
      kind: 'allow_once',
    });
    expect(selectAcpPermissionOption(opts, 'allow_always')).toEqual({
      optionId: 'a-always',
      kind: 'allow_always',
    });
    expect(
      selectAcpPermissionOption(
        [{ optionId: 'r1', name: 'No', kind: 'reject_always' }],
        'allow_once',
      ),
    ).toEqual({ optionId: 'r1', kind: 'reject_always' });
    expect(
      selectAcpPermissionOption([{ optionId: 'c1', name: 'Custom', kind: 'custom' }], 'allow_once'),
    ).toEqual({ optionId: 'c1', kind: 'custom' });
    expect(selectAcpPermissionOption([], 'allow_once')).toBeUndefined();
  });

  it('selects reject_once before reject_always and returns undefined if no reject option exists', () => {
    expect(selectAcpRejectOption(opts)).toEqual({ optionId: 'r-once', kind: 'reject_once' });
    expect(
      selectAcpRejectOption([{ optionId: 'r-always', name: 'Never', kind: 'reject_always' }]),
    ).toEqual({ optionId: 'r-always', kind: 'reject_always' });
    expect(
      selectAcpRejectOption([{ optionId: 'a1', name: 'Allow', kind: 'allow_once' }]),
    ).toBeUndefined();
  });

  it('builds permission request views and maps selected vs cancelled/safety-blocked answers', () => {
    expect(acpPermissionRequestView(null)).toEqual({
      sessionId: null,
      toolCallId: null,
      toolTitle: null,
      toolKind: null,
      options: [],
    });

    const params = {
      sessionId: 's-9',
      toolCall: { toolCallId: 'tc-1', title: 'Bash', kind: 'execute' },
      options: ['ignored', { optionId: 'a1', name: 'Allow', kind: 'allow_once' }, {}],
    };
    expect(acpPermissionRequestView(params)).toEqual({
      sessionId: 's-9',
      toolCallId: 'tc-1',
      toolTitle: 'Bash',
      toolKind: 'execute',
      options: [
        { optionId: 'a1', name: 'Allow', kind: 'allow_once' },
        { optionId: '', name: '', kind: 'unknown' },
      ],
    });

    const selected = mapAcpPermissionAnswer({
      ...BASE,
      params,
      choice: { optionId: 'a1', kind: 'allow_once' },
      policy: 'allow_once',
    });
    expect(selected.kind).toBe('approval');
    expect(selected.payload).toMatchObject({
      source: ACP_SOURCE,
      event: 'request_permission',
      toolCallId: 'tc-1',
      title: 'Bash',
      toolKind: 'execute',
      outcome: { outcome: 'selected', optionId: 'a1', kind: 'allow_once' },
      answered: true,
    });

    const blocked = mapAcpPermissionAnswer({
      ...BASE,
      params: {},
      choice: undefined,
      policy: 'allow_always',
      safetyBlocked: true,
      safetyRisk: 'high',
      safetyReason: 'blocked by policy',
    });
    expect(blocked.payload).toMatchObject({
      safetyBlocked: true,
      safetyRisk: 'high',
      safetyReason: 'blocked by policy',
      outcome: { outcome: 'cancelled', reason: 'blocked by policy' },
    });
    expect(blocked.payload).not.toHaveProperty('title');

    const emptyCancel = mapAcpPermissionAnswer({
      ...BASE,
      params: {},
      choice: undefined,
      policy: 'allow_once',
    });
    expect(emptyCancel.payload).toMatchObject({
      outcome: { outcome: 'cancelled', reason: 'the agent offered no permission options' },
    });
  });
});

describe('acp session updates and notifications', () => {
  it('maps content chunks, unsupported blocks, tool calls, usage, modes, and unknown updates', () => {
    const msg = mapAcpSessionUpdate({
      ...BASE,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    });
    expect(msg.kind).toBe('assistant');
    expect(msg.payload).toMatchObject({
      source: ACP_SOURCE,
      event: 'text_delta',
      text: 'hello',
      ...BASE,
    });

    const thought = mapAcpSessionUpdate({
      ...BASE,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'image', data: 'x' } },
    });
    expect(thought.kind).toBe('raw');
    expect(thought.payload).toMatchObject({ event: 'reasoning', unsupportedContent: 'image' });

    const nonObjContent = mapAcpSessionUpdate({
      ...BASE,
      update: { sessionUpdate: 'agent_message_chunk', content: 'plain' },
    });
    expect(nonObjContent.kind).toBe('raw');
    expect(nonObjContent.payload).toMatchObject({ unsupportedContent: 'unknown' });

    const started = mapAcpSessionUpdate({
      ...BASE,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Read',
        name: 'read_file',
        kind: 'read',
        rawInput: { path: 'a.ts' },
      },
    });
    expect(started.kind).toBe('tool');
    expect(started.payload).toMatchObject({ stage: 'started', toolCallId: 't1', toolKind: 'read' });

    const progress = mapAcpSessionUpdate({
      ...BASE,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' },
    });
    expect(progress.payload).toMatchObject({ stage: 'progress', status: 'in_progress' });

    const ended = mapAcpSessionUpdate({
      ...BASE,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'failed',
        rawOutput: { err: true },
        content: [{ type: 'text', text: 'err' }],
      },
    });
    expect(ended.payload).toMatchObject({ stage: 'ended', status: 'failed' });

    const usage = mapAcpSessionUpdate({
      ...BASE,
      update: {
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 128000,
        tokens: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_tokens: 20,
          cache_write_tokens: 5,
        },
        cost: { amount: 0.02, currency: 'USD' },
      },
    });
    expect(usage.kind).toBe('usage');
    expect(usage.payload).toMatchObject({
      used: 1200,
      size: 128000,
      tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 5 },
      cost: { amount: 0.02, currency: 'USD' },
    });

    const mode = mapAcpSessionUpdate({
      ...BASE,
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'architect' },
    });
    expect(mode.kind).toBe('lifecycle');
    expect(mode.payload).toMatchObject({
      event: 'current_mode_update',
      currentModeId: 'architect',
    });

    for (const lifecycleEvent of [
      'config_option_update',
      'session_info_update',
      'available_commands_update',
      'plan',
      'compaction_update',
      'compaction_summary_chunk',
      'notice',
    ]) {
      const rec = mapAcpSessionUpdate({ ...BASE, update: { sessionUpdate: lifecycleEvent } });
      expect(rec.kind).toBe('lifecycle');
      expect(rec.payload).toMatchObject({ event: lifecycleEvent });
    }

    const unknown = mapAcpSessionUpdate({ ...BASE, update: null });
    expect(unknown.kind).toBe('raw');
    expect(unknown.payload).toMatchObject({
      event: 'session_update',
      sessionUpdate: 'unknown_update',
    });
  });

  it('routes session/update notifications and wraps non-session notifications as raw', () => {
    const routed = mapAcpAgentNotification({
      ...BASE,
      method: 'session/update',
      params: {
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
      },
    });
    expect(routed.kind).toBe('assistant');
    expect(routed.payload).toMatchObject({ text: 'hi' });

    const other = mapAcpAgentNotification({
      ...BASE,
      method: 'custom/ping',
      params: { ok: true },
    });
    expect(other.kind).toBe('raw');
    expect(other.payload).toMatchObject({ event: 'agent_notification', method: 'custom/ping' });
  });
});

describe('acp questions, lifecycle events, and prompt usage', () => {
  it('maps questions, unsupported client methods, and session lifecycle records', () => {
    expect(
      mapAcpQuestion({ ...BASE, method: 'ask', params: { prompt: 'Proceed?' } }).payload,
    ).toMatchObject({ event: 'ask_user', text: 'Proceed?' });
    expect(
      mapAcpQuestion({ ...BASE, method: 'ask', params: { message: 'Confirm?' } }).payload,
    ).toMatchObject({ text: 'Confirm?' });
    expect(mapAcpQuestion({ ...BASE, method: 'ask', params: null }).payload).not.toHaveProperty(
      'text',
    );

    expect(
      mapAcpUnsupportedClientMethod({
        ...BASE,
        method: 'fs/delete',
        code: -32601,
        message: 'not found',
      }),
    ).toMatchObject({
      kind: 'error',
      payload: { event: 'unsupported_client_method', code: -32601 },
    });

    expect(
      mapAcpSessionOpened({ ...BASE, agentPid: 1234, protocolVersion: 1 }).payload,
    ).toMatchObject({ event: 'opened', agentPid: 1234, protocolVersion: 1 });
    expect(
      mapAcpSessionOpened({ ...BASE, agentPid: undefined, protocolVersion: 1 }).payload,
    ).not.toHaveProperty('agentPid');

    expect(
      mapAcpMcpFallback({ ...BASE, reason: 'timeout', diagnostics: 'd' }).payload,
    ).toMatchObject({ event: 'mcp_fallback', reason: 'timeout', diagnostics: 'd' });
    expect(mapAcpAbortRequested(BASE).payload).toMatchObject({ event: 'abort_requested' });
    expect(mapAcpDisposed({ ...BASE, code: 0, signal: null }).payload).toMatchObject({
      event: 'disposed',
      code: 0,
      signal: null,
    });
    expect(
      mapAcpAgentExited({ ...BASE, code: 1, signal: 'SIGTERM', spawnError: 'ENOENT' }),
    ).toMatchObject({ kind: 'error', payload: { event: 'agent_exited', spawnError: 'ENOENT' } });
    expect(
      mapAcpTurnEnded({ ...BASE, outcome: 'completed', stopReason: 'end_turn' }),
    ).toMatchObject({
      kind: 'lifecycle',
      payload: { outcome: 'completed', stopReason: 'end_turn' },
    });
    expect(mapAcpTurnEnded({ ...BASE, outcome: 'failed', error: 'boom' })).toMatchObject({
      kind: 'error',
      payload: { outcome: 'failed', error: 'boom' },
    });
  });

  it('extracts prompt usage from usage or top-level tokens and ignores invalid inputs', () => {
    expect(mapAcpPromptUsage(null)).toBeUndefined();
    expect(mapAcpPromptUsage({})).toBeUndefined();
    expect(mapAcpPromptUsage({ usage: { inputTokens: Number.NaN } })).toBeUndefined();

    const fromUsage = mapAcpPromptUsage({
      usage: {
        used: 500,
        size: 10000,
        inputTokens: 300,
        outputTokens: 200,
        cachedReadTokens: 40,
        cost: { amount: 0.01, currency: 'USD' },
      },
    });
    expect(fromUsage?.kind).toBe('usage');
    expect(fromUsage?.payload).toMatchObject({
      event: 'prompt_usage',
      used: 500,
      size: 10000,
      tokens: { input: 300, output: 200, cacheRead: 40 },
      cost: { amount: 0.01, currency: 'USD' },
    });

    const fromTopTokens = mapAcpPromptUsage({ tokens: { output: 12, cacheWrite: 3 } });
    expect(fromTopTokens?.payload).toMatchObject({
      used: null,
      size: null,
      tokens: { input: 0, output: 12, cacheWrite: 3 },
    });
  });
});
