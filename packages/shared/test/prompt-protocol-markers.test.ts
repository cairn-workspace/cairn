import { describe, expect, test } from 'vitest';
import {
  ACTION_PROPOSAL_CARD_MARKER,
  HAND_BACK_FOLLOW_UP_LABEL,
  HAND_BACK_LABEL,
  HAND_BACK_LABELS,
  HAND_BACK_SCOPE_LABEL,
  IM_WAKE_PROVENANCE_RE,
  MAIL_WAKE_PROVENANCE_RE,
  NEEDS_OWNER_LABEL,
  RUNNER_OFFLINE_NOTICE_PREFIX,
  WAKE_EVENT_HEADER_RE,
  WAKE_HEADER_RE,
  WAKE_MARKER_PREFIX_RE,
  WAKE_PROMPT_PREFIX,
  WAKE_PROVENANCE_LINE_RE,
  WATCH_WAKE_HEADER_RE,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../src/protocol/prompt-protocol-markers.js';

describe('prompt-protocol-markers', () => {
  test('exports canonical wake prefix and header matchers', () => {
    expect(WAKE_PROMPT_PREFIX).toBe('[wake:');
    expect(WAKE_HEADER_RE.exec('[wake:settle] body')?.[1]).toBe('settle');
    expect(WAKE_HEADER_RE.exec('plain text')).toBeNull();
    expect('[wake:failed]   msg'.replace(WAKE_MARKER_PREFIX_RE, '')).toBe('msg');
    expect(IM_WAKE_PROVENANCE_RE.test('[wake:im] provenance=im:telegram:1\nhi')).toBe(true);
    expect(IM_WAKE_PROVENANCE_RE.test('[wake:settle] provenance=watch:1\nhi')).toBe(false);
    expect(MAIL_WAKE_PROVENANCE_RE.test('[wake:mail] provenance=mail:abc\nsubject')).toBe(true);
    expect(MAIL_WAKE_PROVENANCE_RE.test('[wake:im] provenance=im:1\nhi')).toBe(false);
    expect(WAKE_PROVENANCE_LINE_RE.exec('[wake:settle] provenance=watch:t1\nbody')?.[1]).toBe(
      'watch:t1',
    );
    expect(WAKE_PROVENANCE_LINE_RE.exec('[wake:settle] provenance=watch:t1')).toBeNull();

    const eventMatch = WAKE_EVENT_HEADER_RE.exec('[wake:failed] provenance=watch:t2\nboom');
    expect(eventMatch?.[1]).toBe('failed');
    expect(eventMatch?.[2]).toBe('watch:t2');

    const watchMatch = WATCH_WAKE_HEADER_RE.exec('[wake:settle] provenance=watch:t3\ndone');
    expect(watchMatch?.[1]).toBe('settle');
    expect(watchMatch?.[2]).toBe('watch:t3');
    expect(WATCH_WAKE_HEADER_RE.exec('[wake:other] provenance=watch:t3\ndone')).toBeNull();
  });

  test('exports canonical hand-back, needs-owner, runner-offline, action-proposal, and debugtrace markers', () => {
    expect(HAND_BACK_LABEL).toBe('HAND_BACK');
    expect(HAND_BACK_FOLLOW_UP_LABEL).toBe('HAND_BACK_FOLLOW_UP');
    expect(HAND_BACK_SCOPE_LABEL).toBe('HAND_BACK_SCOPE');
    expect(HAND_BACK_LABELS).toEqual(['HAND_BACK', 'HAND_BACK_FOLLOW_UP', 'HAND_BACK_SCOPE']);
    expect(NEEDS_OWNER_LABEL).toBe('NEEDS_OWNER');
    expect(RUNNER_OFFLINE_NOTICE_PREFIX).toBe('runner-offline-');
    expect(ACTION_PROPOSAL_CARD_MARKER).toBe('action-proposal:');
    expect(WORKER_ARTIFACT_CHECK_HEADER).toBe('[产物自检 DEBUGTRACE]');
  });
});
