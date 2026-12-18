import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, test } from 'vitest';
import {
  DISMISSED_QUOTA_STORAGE_KEY,
  type DismissedQuotaState,
  dismissQuotaLanes,
  parseDismissedQuotaState,
  pruneDismissedQuotaState,
  QuotaNotice,
  quotaNoticeCatalog,
  quotaNoticeFingerprint,
  quotaNoticeInfo,
  type QuotaNoticeInfo,
  quotaNoticeLaneKey,
  quotaTaskKey,
  serializeDismissedQuotaState,
  visibleQuotaInfos,
} from '../src/board/quota-notice.js';
import { formatRetryWhen, quotaResumePhrase, todoRetryPhrase } from '../src/board/retry-copy.js';
import type { ModelOption, TodoRecord } from '../src/fixtures/records.js';
import { setActiveLocale } from '../src/i18n/locale.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

const LATER = new Date(2026, 11, 5, 4, 20, 0).getTime();
const SOONER = new Date(2026, 10, 28, 8, 0, 0).getTime();
const COPY_NOW = new Date(2026, 10, 28, 7, 23, 0).getTime();
const SAME_DAY = new Date(2026, 10, 28, 8, 23, 0).getTime();
const SEVEN_DAYS_LATER = new Date(2026, 11, 5, 4, 20, 0).getTime();
const WAIT_NOW = Date.parse('2026-11-29T04:16:00+08:00');

const t = (key: string, params?: Record<string, string | number>): string =>
  params === undefined
    ? key
    : key.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));

function banner(infos: QuotaNoticeInfo[], locale: 'zh' | 'en' = 'zh'): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(QuotaNotice, { infos }),
    }),
  );
}

function lane(over: Partial<QuotaNoticeInfo>): QuotaNoticeInfo {
  return {
    lane: 'Relay 186',
    kind: 'quota',
    kindText: '额度用完',
    count: 1,
    probe: '',
    probeAt: LATER,
    ...over,
  };
}

const held = (over: Partial<TodoRecord> = {}): TodoRecord =>
  ({
    id: 't',
    title: '整理反馈',
    phase: 'building',
    phaseAt: WAIT_NOW - 60_000,
    ...over,
    quotaWait: {
      kind: 'quota',
      providerId: 'claude-pro',
      label: 'Claude Pro',
      modelId: 'claude-sonnet-5-5',
      retryAfterMs: 60_000,
      probeAt: WAIT_NOW + 60_000,
      ...(over.quotaWait ?? {}),
    },
  }) as TodoRecord;

describe('QuotaNotice and quota banner wording', () => {
  test('a task waiting inside an archived project does not raise the banner', () => {
    const archivedHeld = {
      id: 'todo-1',
      title: 'note.md',
      phase: 'building',
      projectId: 'sandbox-archived',
      quotaWait: {
        kind: 'quota',
        providerId: 'antigravity',
        label: 'Antigravity subscription',
        modelId: 'gemini-4-carbon',
        retryAfterMs: 6 * 24 * 3_600_000,
        probeAt: LATER,
      },
    } as TodoRecord;
    expect(quotaNoticeInfo([archivedHeld], new Set(['sandbox-archived']))).toBeNull();
    expect(quotaNoticeInfo([archivedHeld], new Set(['another-project']))).not.toBeNull();
    expect(quotaNoticeInfo([archivedHeld])).not.toBeNull();
  });

  test('one waiting lane says what it waits for and when it resumes', () => {
    const html = banner([lane({})]);
    expect(html).toContain('Relay 186 额度用完');
    expect(html).toContain(`1 个任务 · ${formatRetryWhen(LATER)} 恢复`);
    expect(html).not.toContain('最早');
    expect(html).not.toContain('自动继续');
  });

  test('several lanes name the earliest resume instead of claiming all resume together', () => {
    const html = banner([
      lane({ lane: 'Relay 186', probeAt: LATER }),
      lane({ lane: 'Stub Gateway', probeAt: SOONER }),
    ]);
    expect(html).toContain(`2 个任务额度用完 · 最早 ${formatRetryWhen(SOONER)} 恢复`);
    expect(html).not.toContain('等待额度 ·');
    expect(html).not.toContain('自动继续');
  });

  test('several lanes in English join with English punctuation', () => {
    const text = stripHtmlTags(
      banner(
        [lane({ lane: 'Relay 186', probeAt: LATER }), lane({ lane: 'Stub Gateway', probeAt: SOONER })],
        'en',
      ),
    );
    expect(text).not.toMatch(/[；。]/);
    expect(text).toContain('Until the quota is back these tasks stay where they are');
  });

  test('a rate-limited lane says it is rate limited', () => {
    const html = banner([lane({ kind: 'capacity', kindText: '已限流' })]);
    expect(html).toContain('已限流');
    expect(html).toContain(`${formatRetryWhen(LATER)} 恢复`);
  });

  test('a single waiting lane names the reset time and says the tasks wait in place', () => {
    const html = banner([
      {
        lane: 'Claude Pro',
        kind: 'quota',
        kindText: '额度用完',
        modelId: 'claude-sonnet-5-5',
        count: 1,
        probe: '10:00',
        probeAt: 1000,
      },
    ]);
    const text = stripHtmlTags(html);
    expect(text).toContain('Claude Pro 额度用完');
    expect(text).toContain(`1 个任务 · ${formatRetryWhen(1000)} 恢复`);
    expect(text).toContain('额度恢复前，这些任务停在原处；和 Coordinator 的对话不受影响。');
  });

  test('sums counts across multiple groups instead of reporting group count', () => {
    const html = banner([
      {
        lane: 'anthropic',
        kind: 'quota',
        kindText: '额度用完',
        modelId: 'claude-sonnet-5-5',
        count: 3,
        probe: '10:00',
        probeAt: 1000,
      },
      {
        lane: 'openai',
        kind: 'capacity',
        kindText: '已限流',
        modelId: null,
        count: 2,
        probe: '10:05',
        probeAt: 2000,
      },
    ]);
    expect(stripHtmlTags(html)).toContain('5 个任务额度用完');
  });
});

describe('formatRetryWhen, quotaResumePhrase, and quota wait wording', () => {
  afterEach(() => setActiveLocale('zh'));

  test('a resume later today keeps the bare clock', () => {
    expect(formatRetryWhen(SAME_DAY, COPY_NOW)).not.toContain('月');
  });

  test('a resume on another day carries the date in the UI language', () => {
    setActiveLocale('zh');
    expect(formatRetryWhen(SEVEN_DAYS_LATER, COPY_NOW)).toMatch(/^12月5日 \d{2}:\d{2}$/);
    setActiveLocale('en');
    expect(formatRetryWhen(SEVEN_DAYS_LATER, COPY_NOW)).toMatch(/^December 5 \d{2}:\d{2}$/);
  });

  test('names what it waits for and when it resumes', () => {
    setActiveLocale('zh');
    expect(quotaResumePhrase('quota', SEVEN_DAYS_LATER)).toEqual({
      key: '额度用完 · {time} 恢复',
      params: { time: formatRetryWhen(SEVEN_DAYS_LATER) },
    });
    expect(quotaResumePhrase('capacity', SAME_DAY)).toEqual({
      key: '已限流 · {time} 恢复',
      params: { time: formatRetryWhen(SAME_DAY) },
    });
  });

  test('a hold with no stated resume time does not invent one', () => {
    expect(quotaResumePhrase('quota', null)).toEqual({ key: '额度用完' });
  });

  it('the card phrase names the model and the resume time', () => {
    const phrase = todoRetryPhrase(held());
    expect(phrase?.key).toBe('额度用完 · {model} · {time} 恢复');
    expect(phrase?.params?.model).toBe('claude-sonnet-5-5');
  });

  test('s276: archived and terminal-phase todos are filtered out defensively from quotaNoticeInfo', () => {
    const archived = held({ id: 't-arch', archivedAt: WAIT_NOW });
    const done = held({ id: 't-done', phase: 'done' });
    const failed = held({ id: 't-fail', phase: 'failed' });
    const stopped = held({ id: 't-stop', phase: 'stopped' });
    const closed = held({ id: 't-closed', phase: 'closed' });
    expect(quotaNoticeInfo([archived, done, failed, stopped, closed])).toBeNull();
  });

  test('s276: quotaNoticeFingerprint ignores volatile count and probeAt changes while distinguishing lanes and kinds', () => {
    const a = quotaNoticeFingerprint([lane({ count: 1, probeAt: LATER })]);
    const b = quotaNoticeFingerprint([lane({ count: 2, probeAt: LATER })]);
    const c = quotaNoticeFingerprint([lane({ count: 1, probeAt: SOONER })]);
    const d = quotaNoticeFingerprint([lane({ lane: 'Claude Pro', count: 1, probeAt: LATER })]);
    const e = quotaNoticeFingerprint([lane({ kind: 'capacity', kindText: '已限流', probeAt: LATER })]);
    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(a).not.toBe(d);
    expect(a).not.toBe(e);
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QuotaNotice, { infos: [lane({})], onDismiss: () => {} }),
      }),
    );
    expect(html).toContain('data-testid="quota-notice-dismiss"');
  });

  test('collects affected todoIds, taskKeys, and execution-scoped exhaustedProviders', () => {
    const piTasks = [1, 2, 3, 4].map((n) =>
      held({
        id: `todo-pi-${n}`,
        latestBuildId: `sess-pi-${n}`,
        quotaWait: {
          kind: 'quota',
          providerId: 'pi',
          label: 'pi',
          modelId: null,
          retryAfterMs: 60_000,
          probeAt: LATER,
        },
        execution: {
          runtime: 'pi',
          provider: 'opencode',
          modelId: 'hy4-flash-free',
        },
      }),
    );
    const infos = quotaNoticeInfo(piTasks);
    expect(infos).not.toBeNull();
    expect(infos).toHaveLength(1);
    expect(infos?.[0]?.count).toBe(4);
    expect(infos?.[0]?.providerId).toBe('pi');
    expect(infos?.[0]?.exhaustedProviders).toEqual(['opencode']);
    expect(infos?.[0]?.todoIds).toEqual(['todo-pi-1', 'todo-pi-2', 'todo-pi-3', 'todo-pi-4']);
    expect(infos?.[0]?.taskKeys).toEqual([
      'todo-pi-1:sess-pi-1',
      'todo-pi-2:sess-pi-2',
      'todo-pi-3:sess-pi-3',
      'todo-pi-4:sess-pi-4',
    ]);
  });

  test('dismissed state survives probeAt bumps, count jitter, and transient probe gaps, then clears when tasks finish or switch', () => {
    const makePi = (id: string, probeAt: number, withQuota = true, extra: Partial<TodoRecord> = {}) =>
      held({
        id,
        latestBuildId: `sess-${id}`,
        phase: 'building',
        quotaWait: withQuota
          ? {
              kind: 'quota',
              providerId: 'pi',
              label: 'pi',
              modelId: null,
              retryAfterMs: 60_000,
              probeAt,
            }
          : null,
        execution: { runtime: 'pi', provider: 'opencode', modelId: 'hy4-flash-free' },
        ...extra,
      });

    const initialTodos = ['1', '2', '3', '4'].map((id) => makePi(id, SOONER));
    const initialInfos = quotaNoticeInfo(initialTodos)!;
    const dismissed = dismissQuotaLanes({}, initialInfos);
    expect(visibleQuotaInfos(initialInfos, dismissed)).toBeNull();

    const jitteredTodos = ['1', '2', '3'].map((id) => makePi(id, LATER));
    const jitteredInfos = quotaNoticeInfo(jitteredTodos)!;
    const afterJitter = pruneDismissedQuotaState(dismissed, jitteredTodos, new Set(), jitteredInfos);
    expect(visibleQuotaInfos(jitteredInfos, afterJitter)).toBeNull();

    const backToFour = ['1', '2', '3', '4'].map((id) => makePi(id, LATER + 60_000));
    const backToFourInfos = quotaNoticeInfo(backToFour)!;
    const afterBackToFour = pruneDismissedQuotaState(afterJitter, backToFour, new Set(), backToFourInfos);
    expect(visibleQuotaInfos(backToFourInfos, afterBackToFour)).toBeNull();

    const probingSingle = [makePi('1', LATER, false)];
    const afterProbeGap = pruneDismissedQuotaState(afterBackToFour, probingSingle, new Set(), null);
    expect(Object.hasOwn(afterProbeGap, 'pi|quota')).toBe(true);

    const newLaneTodo = held({
      id: 'todo-claude',
      latestBuildId: 'sess-claude',
      quotaWait: {
        kind: 'quota',
        providerId: 'claude-code',
        label: 'Claude',
        modelId: 'claude-sonnet',
        retryAfterMs: 60_000,
        probeAt: LATER,
      },
      execution: { runtime: 'claude', provider: 'claude-code', modelId: 'claude-sonnet' },
    });
    const mixedTodos = [...backToFour, newLaneTodo];
    const mixedInfos = quotaNoticeInfo(mixedTodos)!;
    const visibleMixed = visibleQuotaInfos(mixedInfos, afterBackToFour);
    expect(visibleMixed?.map(quotaNoticeLaneKey)).toEqual(['Claude|quota']);

    const switchedTodos = ['1', '2', '3', '4'].map((id) =>
      makePi(id, LATER, false, {
        execution: { runtime: 'codebuddy', provider: 'codebuddy', modelId: 'hy4flash-free' },
      }),
    );
    const afterSwitch = pruneDismissedQuotaState(afterBackToFour, switchedTodos, new Set(), null);
    expect(afterSwitch).toEqual({});

    const doneTodos = ['1', '2', '3', '4'].map((id) => makePi(id, LATER, false, { phase: 'done' }));
    expect(pruneDismissedQuotaState(afterBackToFour, doneTodos, new Set(), null)).toEqual({});
  });

  test('parseDismissedQuotaState rejects legacy strings and round-trips v1 state', () => {
    expect(DISMISSED_QUOTA_STORAGE_KEY).toBe('cairn.dismissedQuotaNotice');
    expect(parseDismissedQuotaState('stale-fingerprint')).toEqual({});
    expect(parseDismissedQuotaState('{bad json')).toEqual({});
    expect(parseDismissedQuotaState(JSON.stringify({ v: 1, lanes: { 'pi|quota': { providerId: 'pi', taskKeys: [] } } }))).toEqual({});
    const valid: DismissedQuotaState = {
      'pi|quota': { providerId: 'pi', taskKeys: [quotaTaskKey({ id: 't1', latestBuildId: 'b1' })] },
    };
    const raw = serializeDismissedQuotaState(valid);
    expect(raw).not.toBeNull();
    expect(parseDismissedQuotaState(raw)).toEqual(valid);
    expect(serializeDismissedQuotaState({})).toBeNull();
  });

  test('quotaNoticeCatalog disables exhausted providers and selects the first available alternative', () => {
    const info = quotaNoticeInfo([
      held({
        id: 't-opencode',
        latestBuildId: 's-opencode',
        quotaWait: {
          kind: 'quota',
          providerId: 'pi',
          label: 'pi',
          modelId: null,
          retryAfterMs: 60_000,
          probeAt: SAME_DAY,
        },
        execution: { runtime: 'pi', provider: 'opencode', modelId: 'hy4-flash-free' },
      }),
    ])!;
    const options: ModelOption[] = [
      { runtime: 'pi', provider: 'opencode', providerLabel: 'OpenCode', modelId: 'hy4-flash-free', modelName: 'HY4 Flash Free' },
      { runtime: 'codebuddy', provider: 'codebuddy', providerLabel: 'CodeBuddy', modelId: 'hy4flash-free', modelName: 'HY4 Flash Free' },
      { runtime: 'pi', provider: 'r3-gw', providerLabel: 'R3 网关', modelId: 'claude-sonnet-5', modelName: 'Claude Sonnet 5' },
    ];
    const catalog = quotaNoticeCatalog({
      infos: info,
      options,
      favorites: [
        { provider: 'opencode', modelId: 'hy4-flash-free', thinkingLevel: null },
        { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
      ],
      t,
      now: COPY_NOW,
    });
    expect(catalog.rowState(options[0]!)).toEqual({
      disabled: true,
      note: `额度用完 · ${formatRetryWhen(SAME_DAY, COPY_NOW)} 恢复`,
      wholeProviderOut: `额度用完 · ${formatRetryWhen(SAME_DAY, COPY_NOW)} 恢复`,
    });
    expect(catalog.rowState(options[1]!).disabled).toBe(false);
    expect(catalog.rowState(options[2]!).disabled).toBe(false);
    expect(catalog.inUse).toEqual({ provider: 'codebuddy', modelId: 'hy4flash-free' });
  });

  test('QuotaNotice renders switch-model button when onSwitchModel and todoIds are present, including pending state', () => {
    const info = quotaNoticeInfo([held({ id: 't-1', latestBuildId: 's-1' })])!;
    const idleHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QuotaNotice, {
          infos: info,
          onDismiss: () => {},
          onSwitchModel: () => {},
        }),
      }),
    );
    expect(idleHtml).toContain('data-testid="quota-notice-switch-model"');
    expect(idleHtml).toContain('切换模型');

    const busyHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QuotaNotice, {
          infos: info,
          onDismiss: () => {},
          onSwitchModel: () => {},
          switching: true,
        }),
      }),
    );
    expect(busyHtml).toContain('正在切换…');
    expect(busyHtml).toContain('aria-busy="true"');
    expect(busyHtml).toContain('disabled=""');
  });
});
