import { describe, expect, test } from 'vitest';
import {
  acpToolCallBudgetMs,
  askParkMsForRuntime,
  classifyRetryFailureWithCode,
  isAcpHistoryOnlySessionError,
  oarQuestionParkMsForRuntime,
  turnErrorKind,
} from '../src/index.js';
import {
  diagnoseGithubPush403,
  gitFailureMessage,
  isGithubPushPermissionDenied,
} from '../src/node/git.js';

describe('ACP history-only session classification and doubao budgets', () => {
  test('doubao applies the 60s ACP tool-call timeout budget', () => {
    expect(askParkMsForRuntime('doubao')).toBe(45_000);
    expect(oarQuestionParkMsForRuntime('doubao')).toBe(45_000);
    expect(acpToolCallBudgetMs('doubao')).toBe(50_000);
  });

  test('history-only / stop_unconfirmed errors classify as transient instead of permanent or unknown', () => {
    const raw =
      'unknown: Internal error: Execution could not be confirmed stopped. This session is history-only.';
    expect(isAcpHistoryOnlySessionError(raw)).toBe(true);
    expect(isAcpHistoryOnlySessionError('stop_unconfirmed')).toBe(true);
    expect(isAcpHistoryOnlySessionError('ordinary network error')).toBe(false);
    expect(classifyRetryFailureWithCode(raw, null)).toMatchObject({
      failureClass: 'transient',
      reasonCode: 'runner_disconnect',
    });

    const winCleanup =
      'Descendant cleanup could not be verified: before_cancel windows: timeout (1004 ms); before_cancel windows: timeout (1002 ms); before_cancel windows: timeout (1002 ms)';
    expect(isAcpHistoryOnlySessionError(winCleanup)).toBe(true);
    expect(classifyRetryFailureWithCode(winCleanup, null)).toMatchObject({
      failureClass: 'transient',
      reasonCode: 'runner_disconnect',
    });
    expect(turnErrorKind(winCleanup)).toBe('interrupted');
  });
});

describe('GitHub push 403 diagnosis', () => {
  test('identifies denied pushes and emits an actionable App installation message', () => {
    const raw = 'remote: Permission to cairn-workspace/cairn.git denied to xiechimon.';
    expect(isGithubPushPermissionDenied(raw)).toBe(true);
    expect(isGithubPushPermissionDenied('fatal: unable to access host')).toBe(false);
    const diagnosis = diagnoseGithubPush403(raw, {
      appSlug: 'cairnwright',
      reason: 'repo-not-installed',
    });
    expect(diagnosis).toContain('cairn-workspace/cairn');
    expect(diagnosis).toContain('https://github.com/apps/cairnwright/installations/new');
    expect(diagnosis).toContain('not installed');

    const formatted = gitFailureMessage(
      'push',
      {
        code: 128,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: raw,
      },
      30_000,
    );
    expect(formatted).toContain(raw);
    expect(formatted).toContain('https://github.com/apps/cairnwright/installations/new');
  });
});
