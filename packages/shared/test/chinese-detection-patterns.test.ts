import { describe, expect, it } from 'vitest';
import {
  AFFIRMATIVE_OPTION_ZH,
  CAPACITY_PATTERN,
  HAS_ZH_QUOTA_TIME_HINT_RE,
  IRREVERSIBLE_ACTION,
  LEGACY_CREDENTIAL,
  LEGACY_FILE_COUNT_RE,
  LOCAL_DATE_AND_CLOCK_RE,
  MONTHLY_QUOTA_EXHAUSTED_ZH_RE,
  QUICK_REPLY_DESTRUCTIVE_ACTION,
  QUOTA_EXHAUSTED_ZH_RE,
  QUOTA_PATTERN,
  STANDALONE_QUOTA_LEAD_ZH_RE,
  stripNegatedActions,
  UNSAFE_OPTION_ACTION_ZH,
} from '../src/tools/chinese-detection-patterns.js';

describe('chinese-detection-patterns', () => {
  it('enforces negative-lookahead exceptions on unsafe, irreversible, and destructive action patterns', () => {
    expect(UNSAFE_OPTION_ACTION_ZH.test('确认执行命令')).toBe(true);
    expect(UNSAFE_OPTION_ACTION_ZH.test('切换到执行机')).toBe(false);
    expect(AFFIRMATIVE_OPTION_ZH.test('好的，继续')).toBe(true);
    expect(AFFIRMATIVE_OPTION_ZH.test('暂时不要')).toBe(false);

    expect(IRREVERSIBLE_ACTION.test('删除旧分支')).toBe(true);
    expect(IRREVERSIBLE_ACTION.test('合并用户数据')).toBe(true);
    expect(IRREVERSIBLE_ACTION.test('合并 PR 到 main')).toBe(false);
    expect(IRREVERSIBLE_ACTION.test('提高测试覆盖率')).toBe(false);
    expect(IRREVERSIBLE_ACTION.test('覆盖本地配置')).toBe(true);

    expect(QUICK_REPLY_DESTRUCTIVE_ACTION.test('gh pr merge --admin')).toBe(true);
    expect(QUICK_REPLY_DESTRUCTIVE_ACTION.test('force push main')).toBe(true);
    expect(QUICK_REPLY_DESTRUCTIVE_ACTION.test('提高代码覆盖范围')).toBe(false);
  });

  it('strips negated English and Chinese action clauses while preserving positive clauses and cancel-subscription', () => {
    const en = stripNegatedActions('Do not delete the database, and run tests');
    expect(en).not.toContain('delete');
    expect(en).toContain('run tests');

    const zh = stripNegatedActions('先别发送邮件，然后检查日志');
    expect(zh).not.toContain('发送邮件');
    expect(zh).toContain('检查日志');

    expect(stripNegatedActions('立即取消订阅')).toContain('取消订阅');
  });

  it('distinguishes quota exhaustion, capacity throttling, and Chinese date/time hints', () => {
    expect(QUOTA_PATTERN.test('HTTP 402 Payment Required')).toBe(true);
    expect(QUOTA_PATTERN.test('账号余额不足')).toBe(true);
    expect(QUOTA_PATTERN.test('HTTP 429 Too Many Requests')).toBe(false);

    expect(CAPACITY_PATTERN.test('HTTP 429 Too Many Requests')).toBe(true);
    expect(CAPACITY_PATTERN.test('HTTP 429')).toBe(true);
    expect(CAPACITY_PATTERN.test('服务限流，请稍后')).toBe(true);
    expect(CAPACITY_PATTERN.test('HTTP 402 billing')).toBe(false);

    expect(QUOTA_EXHAUSTED_ZH_RE.test('本月免费额度已用完')).toBe(true);
    expect(STANDALONE_QUOTA_LEAD_ZH_RE.test('今日额度已耗尽。')).toBe(true);
    expect(STANDALONE_QUOTA_LEAD_ZH_RE.test('提示：今日额度已耗尽')).toBe(false);
    expect(MONTHLY_QUOTA_EXHAUSTED_ZH_RE.test('本月额度已达上限')).toBe(true);
    expect(HAS_ZH_QUOTA_TIME_HINT_RE.test('额度将在 5 月 1 日重置')).toBe(true);

    const clockMatch = LOCAL_DATE_AND_CLOCK_RE.exec('2027 年 1 月 15 日 下午 3：05');
    expect(clockMatch?.slice(1, 7)).toEqual(['2027', '1', '15', '下午', '3', '05']);

    expect(LEGACY_CREDENTIAL.test('git 凭据来源：machine（mac-mini）')).toBe(true);
    expect(LEGACY_FILE_COUNT_RE.exec('12 个文件')?.[1]).toBe('12');
  });
});
