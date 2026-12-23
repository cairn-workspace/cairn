import { describe, expect, it } from 'vitest';
import {
  BROWSER_AUTH_HEADER,
  CAIRN_HEADERS,
  COMPOSER_DRAFT_MAX_CHARS,
  COMPOSER_DRAFT_SCOPE_RE,
  COMPUTER_ACK_HEADER,
  LOCAL_MERGE_REF_PREFIX,
  localMergeRef,
  MAX_SKILL_FILE_BYTES,
  MAX_SYNC_SKILL_FILE_BYTES,
  OAR_APPROVAL_REQUEST_PREFIX,
  OAR_QUESTION_SESSION_PREFIX,
  OAR_SESSION_PREFIX,
  OWNER_CHANNEL_HEADER,
  oarSessionCreator,
  PUBLISHED_BRANCH_REF_PREFIX,
  PUSH_CHECK_REF_PREFIX,
  publishedBranchRef,
  pushCheckRef,
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
  SHIP_OBJECTS_REF_PREFIX,
  shipObjectsRef,
  TASK_BRANCH_PREFIX,
  TURN_ERROR_ID_PREFIX,
  taskBranch,
  turnErrorId,
  WATCH_PROVENANCE_PREFIX,
  WORKER_MARKER_MAX_FIELD_CHARS,
} from '../src/index.js';

describe('single-source shared constants (#6196)', () => {
  it('builds canonical git ref and branch names', () => {
    expect(TASK_BRANCH_PREFIX).toBe('cairn/task-');
    expect(taskBranch('s1')).toBe('cairn/task-s1');
    expect(PUBLISHED_BRANCH_REF_PREFIX).toBe('refs/cairn/published/');
    expect(publishedBranchRef('cairn/task-s1')).toBe('refs/cairn/published/cairn/task-s1');
    expect(LOCAL_MERGE_REF_PREFIX).toBe('refs/cairn/local-merges/');
    expect(localMergeRef('b1')).toBe('refs/cairn/local-merges/b1');
    expect(SHIP_OBJECTS_REF_PREFIX).toBe('refs/cairn/ship-objects/');
    expect(shipObjectsRef('ship-1')).toBe('refs/cairn/ship-objects/ship-1');
    expect(PUSH_CHECK_REF_PREFIX).toBe('refs/cairn/push-check/');
    expect(pushCheckRef('proof-1')).toBe('refs/cairn/push-check/proof-1');
  });

  it('keeps header aliases pointing at CAIRN_HEADERS', () => {
    expect(OWNER_CHANNEL_HEADER).toBe(CAIRN_HEADERS.ownerChannel);
    expect(COMPUTER_ACK_HEADER).toBe(CAIRN_HEADERS.computerAck);
    expect(BROWSER_AUTH_HEADER).toBe(CAIRN_HEADERS.browserAuth);
    for (const value of Object.values(CAIRN_HEADERS)) {
      expect(value).toMatch(/^x-cairn-[a-z-]+$/);
    }
  });

  it('exposes canonical protocol markers and helpers', () => {
    expect(OAR_QUESTION_SESSION_PREFIX).toBe('oar-question-session:');
    expect(OAR_SESSION_PREFIX).toBe('oar-session:');
    expect(oarSessionCreator('sess_1')).toBe('oar-session:sess_1');
    expect(OAR_APPROVAL_REQUEST_PREFIX).toBe('oar-approval-request:');
    expect(QUESTION_ANSWER_FOLLOWUP_PREFIX).toBe('question-answer-');
    expect(QUESTION_CANCEL_FOLLOWUP_PREFIX).toBe('question-cancel-');
    expect(WATCH_PROVENANCE_PREFIX).toBe('watch:');
    expect(TURN_ERROR_ID_PREFIX).toBe('chief-err-');
    expect(turnErrorId('step_1')).toBe('chief-err-step_1');
  });

  it('keeps shared limits and draft scope regex consistent', () => {
    expect(MAX_SYNC_SKILL_FILE_BYTES).toBe(262_144);
    expect(MAX_SYNC_SKILL_FILE_BYTES).toBeLessThanOrEqual(MAX_SKILL_FILE_BYTES);
    expect(WORKER_MARKER_MAX_FIELD_CHARS).toBe(500);
    expect(COMPOSER_DRAFT_MAX_CHARS).toBe(100_000);
    expect(COMPOSER_DRAFT_SCOPE_RE.test('chief')).toBe(true);
    expect(COMPOSER_DRAFT_SCOPE_RE.test('chief:abc_1')).toBe(true);
    expect(COMPOSER_DRAFT_SCOPE_RE.test('todo:t-1')).toBe(true);
    expect(COMPOSER_DRAFT_SCOPE_RE.test('bad:scope')).toBe(false);
  });
});
