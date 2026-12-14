import { describe, expect, test } from 'vitest';
import { quotaNoticeInfo } from '../src/board/quota-notice.js';
import { formatRetryWhen, quotaResumePhrase, scheduledRetryPhrase } from '../src/board/retry-copy.js';
import { taskRowCopy } from '../src/board/tasks-sections.js';
import { quotaResumeArmed } from '../src/board/use-quota-resume.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { EN } from '../src/i18n/en.js';
import { setActiveLocale } from '../src/i18n/locale.js';

const AT = new Date(2026, 11, 5, 4, 20, 0).getTime();

function held(patch: Partial<TodoRecord> = {}): TodoRecord {
  return {
    id: 'todo-quota',
    title: 'Quota task',
    phase: 'building',
    section: 'working',
    latestBuildId: 'build-quota',
    quotaWait: {
      kind: 'quota',
      providerId: 'relay-186',
      label: 'Relay 186',
      modelId: null,
      retryAfterMs: 6 * 24 * 3_600_000,
      probeAt: AT,
      userResumeAt: null,
    },
    ...patch,
  } as TodoRecord;
}

describe('quota 到点继续', () => {
  test('the row reads 额度用完 · hh:mm 恢复 and offers the resume action', () => {
    setActiveLocale('zh');
    const todo = held();
    expect(quotaResumePhrase('quota', AT)).toEqual({
      key: '额度用完 · {time} 恢复',
      params: { time: formatRetryWhen(AT) },
    });
    expect(taskRowCopy({ todo, section: 'working' }).what).toEqual(
      quotaResumePhrase('quota', AT),
    );
    expect(quotaResumeArmed(todo)).toBe(false);
  });

  test('arming and disarming is one stored resume time on the step', () => {
    expect(quotaResumeArmed(held())).toBe(false);
    expect(quotaResumeArmed(held({ quotaWait: { ...held().quotaWait!, userResumeAt: AT } }))).toBe(
      true,
    );
  });

  test('the English copy names the reset time and the same action', () => {
    const phrase = quotaResumePhrase('quota', AT);
    expect(EN[phrase.key]).toContain('Out of quota');
    expect(EN[phrase.key]).toContain('{time}');
    expect(EN['到点继续']).toBe('Resume at reset');
  });

  test('the banner never claims an automatic resume', () => {
    setActiveLocale('zh');
    const infos = quotaNoticeInfo([held()]);
    expect(infos).not.toBeNull();
    const html = JSON.stringify(infos);
    expect(html).toContain('额度用完');
    expect(html).not.toContain('自动继续');
  });

  test('the retry hint is one line with no attempt ceiling', () => {
    const retry = {
      state: 'scheduled' as const,
      failureClass: 'unknown' as const,
      reasonCode: 'unknown' as const,
      attempt: 9,
      nextRetryAt: AT,
    };
    expect(scheduledRetryPhrase(retry)).toEqual({
      key: '自动重试中 · 第 {attempt} 次 · 下次 {time}',
      params: { attempt: 9, time: formatRetryWhen(AT) },
    });
  });
});
