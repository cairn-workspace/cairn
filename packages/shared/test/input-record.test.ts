import { describe, expect, it } from 'vitest';
import {
  inputRepeatFilter,
  isMainCatchUpClientMessageId,
  isQuotaContinueOrigin,
  mainCatchUpClientMessageId,
  SYSTEM_INPUT,
  shipClientMessageId,
  systemInputSourceOf,
} from '../src/protocol/input-record.js';

describe('protocol/input-record', () => {
  it('identifies quota-continue origins and system input sources', () => {
    expect(isQuotaContinueOrigin(SYSTEM_INPUT.quotaResumed)).toBe(true);
    expect(isQuotaContinueOrigin(SYSTEM_INPUT.quotaSwitched)).toBe(true);
    expect(isQuotaContinueOrigin(SYSTEM_INPUT.mainCatchUp)).toBe(false);
    expect(isQuotaContinueOrigin({ kind: 'user', source: 'quota-resumed' })).toBe(false);
    expect(isQuotaContinueOrigin(null)).toBe(false);

    expect(systemInputSourceOf(null)).toBeNull();
    expect(systemInputSourceOf({ origin: { kind: 'user' } })).toBeNull();
    expect(systemInputSourceOf({ origin: SYSTEM_INPUT.worktreeBoundary })).toBe(
      'worktree-boundary',
    );
    expect(systemInputSourceOf({ origin: { kind: 'notification', source: 'custom' } })).toBe(
      'other',
    );

    const shipId = shipClientMessageId('42');
    const catchUpId = mainCatchUpClientMessageId('abc123', '42');
    expect(isMainCatchUpClientMessageId(catchUpId)).toBe(true);
    expect(isMainCatchUpClientMessageId(shipId)).toBe(false);
    expect(systemInputSourceOf({ clientMessageId: shipId })).toBe('ship');
    expect(systemInputSourceOf({ clientMessageId: catchUpId })).toBe('main-catch-up');
    expect(systemInputSourceOf({ clientMessageId: 'regular-1' })).toBeNull();
  });

  it('filters runtime user_message echoes and server-recorded clientMessageId duplicates in order', () => {
    const isRepeat = inputRepeatFilter();

    expect(isRepeat({ control: 'send', input: '  run tests  ' })).toBe(false);
    expect(isRepeat({ event: 'user_message', input: 'run tests' })).toBe(true);
    expect(isRepeat({ event: 'user_message', input: 'run tests' })).toBe(false);

    expect(isRepeat({ clientMessageId: 'c1', text: 'merge now' })).toBe(false);
    expect(isRepeat({ control: 'send', input: 'merge now' })).toBe(true);
    expect(isRepeat({ event: 'user_message', input: 'merge now' })).toBe(true);
    expect(isRepeat({ event: 'user_message', input: 'merge now' })).toBe(false);
  });
});
