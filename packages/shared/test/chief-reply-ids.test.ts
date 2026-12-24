import { describe, expect, it } from 'vitest';
import { isChiefReplyId, isChiefStepReplyId, isInterimChiefSegmentId } from '../src/index.js';

describe('a Coordinator reply row belongs to the turn that wrote it', () => {
  it('a turn owns its final reply, its segments and its steer replies, and nothing else', () => {
    expect(isChiefStepReplyId('chief-msg-s1', 's1')).toBe(true);
    expect(isChiefStepReplyId('chief-msg-s1-seg-2', 's1')).toBe(true);
    expect(isChiefStepReplyId('chief-msg-s1-steer-x', 's1')).toBe(true);
    expect(isChiefStepReplyId('chief-msg-s10', 's1')).toBe(false);
    expect(isChiefStepReplyId('chief-msg-s2', 's1')).toBe(false);
    expect(isChiefStepReplyId(undefined, 's1')).toBe(false);
  });

  it('any Coordinator reply is recognised, and only Coordinator replies', () => {
    expect(isChiefReplyId('chief-msg-s2')).toBe(true);
    expect(isChiefReplyId('quick-replies-s2')).toBe(false);
    expect(isChiefReplyId(undefined)).toBe(false);
  });

  it('only the in-progress segments of a turn are interim', () => {
    expect(isInterimChiefSegmentId('chief-msg-s1-seg-0')).toBe(true);
    expect(isInterimChiefSegmentId('chief-msg-s1-steer-a')).toBe(true);
    expect(isInterimChiefSegmentId('chief-msg-s1')).toBe(false);
    expect(isInterimChiefSegmentId(undefined)).toBe(false);
  });
});
