import { describe, expect, test } from 'vitest';
import {
  AUTOMATIC_RETRY_ROW_KIND,
  automaticRetryRowContent,
  BUILD_FAILURE_ROW_KIND,
  buildFailureRowContent,
  buildReworkReuseNote,
  COMPACTION_BOUNDARY_ROW_KIND,
  GIT_CREDENTIAL_ROW_KIND,
  gitCredentialRowContent,
  reworkNoteWithoutReason,
  systemRowOf,
  WORKSPACE_HOOK_ROW_KIND,
  workspaceHookRowContent,
} from '../src/index.js';

describe('structured system rows', () => {
  test('writers round-trip through systemRowOf', () => {
    expect(
      systemRowOf(
        workspaceHookRowContent({
          name: 'resume',
          status: 'ok',
          exitCode: 0,
          output: 'Done in 859ms\n',
          totalChars: 20,
          ms: 2589,
        }),
      ),
    ).toEqual({
      kind: WORKSPACE_HOOK_ROW_KIND,
      name: 'resume',
      status: 'ok',
      exitCode: 0,
      ms: 2589,
      output: 'Done in 859ms',
      omittedChars: 6,
    });
    expect(systemRowOf(gitCredentialRowContent('machine'))).toEqual({
      kind: GIT_CREDENTIAL_ROW_KIND,
      source: 'machine',
    });
    expect(
      systemRowOf(
        buildFailureRowContent({
          reason: 'git commit failed (exit 1)',
          commits: ['a1cfe71'],
          files: ['a.ts'],
          pr: { number: 7, url: null },
        }),
      ),
    ).toEqual({
      kind: BUILD_FAILURE_ROW_KIND,
      reason: 'git commit failed (exit 1)',
      files: ['a.ts'],
      fileCount: 1,
      commits: ['a1cfe71'],
      pr: { number: 7, url: null },
    });
  });

  test('rows stored before the structured kinds still parse', () => {
    expect(systemRowOf('.agents/setup hook failed (exit 2)\nboom')).toMatchObject({
      kind: WORKSPACE_HOOK_ROW_KIND,
      name: 'setup',
      status: 'failed',
      exitCode: 2,
      output: 'boom',
    });
    expect(
      systemRowOf('.agents/setup hook timed out after 1200s — process group killed'),
    ).toMatchObject({ status: 'timeout', ms: 1_200_000, output: '' });
    expect(systemRowOf('git 凭据来源：machine（执行机本机 git 凭据）')).toEqual({
      kind: GIT_CREDENTIAL_ROW_KIND,
      source: 'machine',
    });
    expect(
      systemRowOf(
        [
          '构建步兜底报告：本步异常结束，以下由系统根据已知记录生成。',
          '- 失败原因：git commit failed (exit 1): On branch x',
          'Your branch has diverged',
          '- 已知改动：没有改动记录',
          '- PR：#12 https://github.com/o/r/pull/12',
          '- 下一步：看过失败原因后带反馈重跑。',
        ].join('\n'),
      ),
    ).toEqual({
      kind: BUILD_FAILURE_ROW_KIND,
      reason: 'git commit failed (exit 1): On branch x\nYour branch has diverged',
      files: null,
      fileCount: null,
      commits: [],
      pr: { number: 12, url: 'https://github.com/o/r/pull/12' },
    });
  });

  test('a legacy report that listed only the first ten files keeps its real file count', () => {
    const names = Array.from({ length: 10 }, (_, index) => `f${index}.ts`);
    const row = systemRowOf(
      [
        '构建步兜底报告：本步异常结束，以下由系统根据已知记录生成。',
        '- 失败原因：boom',
        `- 已知改动：15 个文件（${names.join('、')} 等）`,
        '- PR：无',
        '- 下一步：看过失败原因后带反馈重跑。',
      ].join('\n'),
    );
    expect(row).toMatchObject({ fileCount: 15, files: names });
  });

  test('a compaction boundary round-trips with its trigger and pre-tokens', () => {
    expect(
      systemRowOf(
        JSON.stringify({
          kind: COMPACTION_BOUNDARY_ROW_KIND,
          trigger: 'auto',
          preTokens: 120_000,
        }),
      ),
    ).toEqual({ kind: COMPACTION_BOUNDARY_ROW_KIND, trigger: 'auto', preTokens: 120_000 });
    expect(systemRowOf(JSON.stringify({ kind: COMPACTION_BOUNDARY_ROW_KIND }))).toEqual({
      kind: COMPACTION_BOUNDARY_ROW_KIND,
    });
  });

  test('ordinary notes and other structured kinds are not system rows', () => {
    expect(systemRowOf('返工回到本分支继续。')).toBeNull();
    expect(systemRowOf(JSON.stringify({ kind: 'schedule-wake', stepId: 's1' }))).toBeNull();
    expect(systemRowOf('{not json')).toBeNull();
    expect(systemRowOf([{ type: 'text', text: 'hi' }])).toBeNull();
  });

  test('the rework note never carries the failure reason', () => {
    expect(buildReworkReuseNote({ prNumber: 9 })).toBe('返工回到本分支继续，更新原 PR #9。');
    expect(reworkNoteWithoutReason('返工回到本分支继续。上一轮失败原因：boom。')).toBe(
      '返工回到本分支继续。',
    );
  });

  test('automatic retry rows round-trip, redact before clipping, and parse legacy formats', () => {
    const skKey = `sk-${'k'.repeat(28)}`;
    const prefix = `${'x'.repeat(389)} `;
    const content = automaticRetryRowContent({
      attempt: 2,
      maxAttempts: null,
      reasonCode: 'runtime_exited',
      failureClass: 'transient',
      detail: { runtime: 'antigravity', exitCode: 137 },
      priorError: `\u001b[31m${prefix}${skKey}\u001b[0m`,
    });
    const parsed = systemRowOf(content);
    expect(parsed).toMatchObject({
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: 2,
      maxAttempts: null,
      reasonCode: 'runtime_exited',
      failureClass: 'transient',
      detail: { runtime: 'antigravity', exitCode: 137 },
    });
    if (parsed?.kind !== AUTOMATIC_RETRY_ROW_KIND) throw new Error('expected automatic-retry row');
    expect(parsed.priorError).not.toBeNull();
    expect(parsed.priorError?.length ?? 0).toBeLessThanOrEqual(400);
    expect(parsed.priorError).not.toContain('sk-');
    expect(parsed.priorError).toContain('[REDA');

    expect(systemRowOf('Automatic retry after rate limit')).toEqual({
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: 0,
      maxAttempts: null,
      reasonCode: 'rate_limit',
      failureClass: 'rate_limit',
      detail: null,
      priorError: null,
    });
    expect(systemRowOf('Automatic retry 2/3')).toEqual({
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: 2,
      maxAttempts: 3,
      reasonCode: 'unknown',
      failureClass: 'unknown',
      detail: null,
      priorError: null,
    });
    expect(systemRowOf('Automatic retry 4')).toEqual({
      kind: AUTOMATIC_RETRY_ROW_KIND,
      attempt: 4,
      maxAttempts: null,
      reasonCode: 'unknown',
      failureClass: 'transient',
      detail: null,
      priorError: null,
    });
  });
});
