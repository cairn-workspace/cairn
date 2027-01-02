import { describe, expect, it } from 'vitest';
import {
  createProviderFailureFoldState,
  foldProviderFailureRecord,
  resolveProviderFailurePayload,
} from '../src/runtime/oar/oar-stream-provider-failure.js';

describe('oar-stream-provider-failure', () => {
  it('prefers structured provider failures and ignores subagent, teardown, and runner_refused noise', () => {
    const state = createProviderFailureFoldState();
    foldProviderFailureRecord(state, {
      kind: 'error',
      payload: { agentPath: ['worker-1'], code: 'subagent_err' },
    });
    foldProviderFailureRecord(state, {
      kind: 'error',
      payload: { event: 'exited', code: 'exit_1' },
    });
    foldProviderFailureRecord(state, {
      kind: 'error',
      payload: { event: 'cleanup', message: 'cleanup noise' },
    });
    foldProviderFailureRecord(state, {
      kind: 'error',
      payload: { event: 'runner_refused', message: 'refused' },
    });
    expect(resolveProviderFailurePayload(state)).toBeNull();
    expect(state.latestErrorPayload).toEqual({ event: 'runner_refused', message: 'refused' });

    const structured = { event: 'control_rejected', reason: 'rate_limit' };
    foldProviderFailureRecord(state, { kind: 'error', payload: structured });
    foldProviderFailureRecord(state, { kind: 'error', payload: { message: 'later generic' } });
    expect(resolveProviderFailurePayload(state)).toEqual(structured);
  });

  it('clears prior structured error on non-failed lifecycle turn_ended and uses subsequent fallback', () => {
    const state = createProviderFailureFoldState();
    foldProviderFailureRecord(state, {
      kind: 'error',
      payload: { code: 'stale_err' },
    });
    foldProviderFailureRecord(state, {
      kind: 'lifecycle',
      payload: { event: 'turn_ended', outcome: 'completed' },
    });
    expect(resolveProviderFailurePayload(state)).toBeNull();

    const fallback = { message: 'post-turn transport error' };
    foldProviderFailureRecord(state, { kind: 'error', payload: fallback });
    expect(resolveProviderFailurePayload(state)).toEqual(fallback);
  });

  it('keeps failed lifecycle turn_ended as structured failure', () => {
    const state = createProviderFailureFoldState();
    const failedTurn = { event: 'turn_ended', outcome: 'failed', reason: 'quota' };
    foldProviderFailureRecord(state, { kind: 'lifecycle', payload: failedTurn });
    expect(resolveProviderFailurePayload(state)).toEqual(failedTurn);
  });
});
