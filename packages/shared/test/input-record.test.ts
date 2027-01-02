import { describe, expect, it } from 'vitest';
import {
  inputRepeatFilter,
  inputSenderOf,
  isMainCatchUpClientMessageId,
  isQuotaContinueOrigin,
  mainCatchUpClientMessageId,
  SYSTEM_INPUT,
  shipClientMessageId,
  systemInputSourceOf,
} from '../src/protocol/input-record.js';
import { QUESTION_CANCEL_FOLLOWUP_PREFIX } from '../src/protocol/markers.js';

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

describe('who wrote an input', () => {
  it.each([
    [{ origin: 'user' }, 'owner'],
    [{ origin: { kind: 'user', source: 'owner' } }, 'owner'],
    [{ origin: 'coordinator' }, 'coordinator'],
    [{ origin: { kind: 'user', source: 'message_task' } }, 'coordinator'],
    [{ clientMessageId: 'ship-1' }, 'coordinator'],
    [{ clientMessageId: 'steer-followup-1' }, 'coordinator'],
    [{ origin: 'system', clientMessageId: 'schedule-1' }, 'system'],
    [{ origin: { kind: 'automation', source: 'schedule' } }, 'system'],
    [{ clientMessageId: 'schedule-1' }, 'system'],
    [{ origin: 'user', clientMessageId: 'schedule-1' }, 'owner'],
    [{ origin: { kind: 'automation', source: 'quota-resumed' } }, 'system'],
    [{ origin: { kind: 'notification' } }, 'system'],
    [{ origin: 'user', clientMessageId: mainCatchUpClientMessageId('abc', 's1') }, 'system'],
    [{ text: 'no sender' }, undefined],
    [{ origin: 'elsewhere' }, undefined],
    [null, undefined],
  ])('%j', (payload, sender) => {
    expect(inputSenderOf(payload)).toBe(sender);
  });

  it('a skipped question is told by Cairn, not by the owner (#9488)', () => {
    expect(
      inputSenderOf({
        origin: { kind: 'user' },
        clientMessageId: `${QUESTION_CANCEL_FOLLOWUP_PREFIX}ask-1`,
      }),
    ).toBe('system');
  });
});
