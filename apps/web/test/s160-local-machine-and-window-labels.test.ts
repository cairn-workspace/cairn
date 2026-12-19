import { describe, expect, it } from 'vitest';
import { type AccountWindowLike, windowLabel } from '../src/components/accounts/account-vendors.js';
import { EN } from '../src/i18n/en.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import * as projectMachine from '../src/pages/project-machine.js';

const tZh: TFunc = (source, vars) => translate('zh', EN, source, vars);
const tEn: TFunc = (source, vars) => translate('en', EN, source, vars);

describe('s160 #3: defaultLocalProjectMachineId', () => {
  it('prefers the server-host local runner when present', () => {
    expect(typeof projectMachine.defaultLocalProjectMachineId).toBe('function');
    expect(
      projectMachine.defaultLocalProjectMachineId([
        { id: 'm-remote-1', kind: 'remote' },
        { id: 'm-local', kind: 'local' },
        { id: 'm-remote-2', kind: 'remote' },
      ]),
    ).toBe('m-local');
  });

  it('auto-selects the sole runner when only 1 remote runner is registered', () => {
    expect(typeof projectMachine.defaultLocalProjectMachineId).toBe('function');
    expect(
      projectMachine.defaultLocalProjectMachineId([{ id: 'm-remote-only', kind: 'remote' }]),
    ).toBe('m-remote-only');
  });

  it('returns null when multiple remote runners exist without a local runner', () => {
    expect(typeof projectMachine.defaultLocalProjectMachineId).toBe('function');
    expect(
      projectMachine.defaultLocalProjectMachineId([
        { id: 'm-remote-1', kind: 'remote' },
        { id: 'm-remote-2', kind: 'remote' },
      ]),
    ).toBeNull();
  });

  it('returns null for undefined or empty machine list', () => {
    expect(typeof projectMachine.defaultLocalProjectMachineId).toBe('function');
    expect(projectMachine.defaultLocalProjectMachineId(undefined)).toBeNull();
    expect(projectMachine.defaultLocalProjectMachineId([])).toBeNull();
  });
});

describe('s160 #4: windowLabel structured localization (zh & en)', () => {
  const fiveHourEn = translate('en', EN, '5 小时');
  const weeklyEn = translate('en', EN, '每周');

  it('formats Claude standard and model-scoped windows', () => {
    expect(windowLabel('five_hour', tZh)).toBe('5 小时');
    expect(windowLabel('five_hour', tEn)).toBe(fiveHourEn);

    expect(windowLabel('seven_day', tZh)).toBe('每周');
    expect(windowLabel('seven_day', tEn)).toBe(weeklyEn);

    const sonnetWindow: AccountWindowLike = {
      name: 'seven_day_sonnet',
      id: 'seven_day_sonnet',
      durationMs: 604_800_000,
      scope: { kind: 'model', name: 'Fable' },
    };
    expect(windowLabel(sonnetWindow, tZh)).toBe('Fable · 每周');
    expect(windowLabel(sonnetWindow, tEn)).toBe(`Fable · ${weeklyEn}`);
  });

  it('formats Codex primary (5h) and secondary (weekly) windows via durationMs', () => {
    const codexPrimary: AccountWindowLike = {
      name: 'codex:primary',
      id: 'codex:primary',
      durationMs: 18_000_000,
      scope: { kind: 'account' },
    };
    expect(windowLabel(codexPrimary, tZh)).toBe('5 小时');
    expect(windowLabel(codexPrimary, tEn)).toBe(fiveHourEn);

    const codexSecondary: AccountWindowLike = {
      name: 'codex:secondary',
      id: 'codex:secondary',
      durationMs: 604_800_000,
      scope: { kind: 'account' },
    };
    expect(windowLabel(codexSecondary, tZh)).toBe('每周');
    expect(windowLabel(codexSecondary, tEn)).toBe(weeklyEn);
  });

  it('formats custom durationMs windows in Chinese and English', () => {
    const custom2h: AccountWindowLike = {
      name: 'custom_2h',
      durationMs: 7_200_000,
    };
    expect(windowLabel(custom2h, tZh)).toBe('2 小时');
    expect(windowLabel(custom2h, tEn)).toBe(translate('en', EN, '{n} 小时', { n: 2 }));
  });
});

describe('every vendor quota window reads as a period, never as its raw id', () => {
  const HOUR = 3_600_000;
  const WEEK = 7 * 24 * HOUR;
  const account = { kind: 'account' } as const;
  const stored = (id: string, rest: Omit<Exclude<AccountWindowLike, string>, 'name' | 'id'> = {}) => ({
    name: id,
    id,
    ...rest,
  });
  const cases: [string, AccountWindowLike, string][] = [
    ['Claude session', stored('five_hour', { durationMs: 5 * HOUR, scope: account }), '5 小时'],
    ['Claude week', stored('seven_day', { durationMs: WEEK, scope: account }), '每周'],
    ['Claude OAuth apps week', stored('seven_day_oauth_apps', { durationMs: WEEK }), 'OAuth 应用 · 每周'],
    ['Claude Opus week', stored('seven_day_opus', { durationMs: WEEK, scope: { kind: 'model', name: 'Opus' } }), 'Opus · 每周'],
    ['Claude model week', stored('model_scoped:Fable', { durationMs: WEEK, scope: { kind: 'model', name: 'Fable' } }), 'Fable · 每周'],
    ['Claude extra usage', stored('extra_usage', { scope: account }), '额外用量'],
    ['Codex session', stored('codex:primary', { durationMs: 5 * HOUR, scope: account }), '5 小时'],
    ['Codex week', stored('codex:secondary', { durationMs: WEEK, scope: account }), '每周'],
    ['Codex session from a runner that sends no duration', stored('codex:primary', { scope: account }), '5 小时'],
    ['Codex week from a runner that sends no duration', stored('codex:secondary', { scope: account }), '每周'],
    ['Codex model bucket', stored('codex_bengalfox:primary', { durationMs: 5 * HOUR, scope: { kind: 'model', name: 'GPT-5.3-Codex-Spark' } }), 'GPT-5.3-Codex-Spark · 5 小时'],
    ['Antigravity Gemini session', stored('gemini-5h', { durationMs: 5 * HOUR, scope: { kind: 'models', name: 'Gemini Models' } }), 'Gemini · 5 小时'],
    ['Antigravity Claude/GPT week', stored('3p-weekly', { durationMs: WEEK, scope: { kind: 'models', name: 'Claude and GPT Models' } }), 'Claude / GPT · 每周'],
    ['Grok monthly included usage', { name: 'Monthly included usage', scope: account }, '每月'],
    ['Grok included usage', { name: 'Included usage', scope: account }, '套餐额度'],
    ['Grok pay-as-you-go', { name: 'Pay-as-you-go', scope: account }, '按量付费'],
    ['OpenCode Go billing period', 'billing_period', '计费周期'],
    ['OpenRouter key credit', 'credit', '额度'],
    ['a window nobody has named yet', stored('team_pool:burst_limit'), 'Team pool burst limit'],
  ];

  it.each(cases)('%s', (_, window, zh) => {
    expect(windowLabel(window, tZh)).toBe(zh);
    for (const t of [tZh, tEn]) expect(windowLabel(window, t)).not.toMatch(/\w+[:_]\w+/);
  });
});
