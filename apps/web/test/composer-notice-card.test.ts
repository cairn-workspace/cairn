import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Monitor } from 'lucide-react';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { QuotaNotice } from '../src/board/quota-notice.js';
import { runnerStep, SetupPrompt } from '../src/board/setup-prompt.js';
import { ChiefConnectionBanner, ChiefOutageBanner } from '../src/chief/chief-outage-banner.js';
import { QueueWaitCard, TurnFailureCard } from '../src/chief/turn-failure.js';
import { ComposerNotice } from '../src/components/chat/composer-notice.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { EN } from '../src/i18n/en.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';

const zh: TFunc = (key, vars) => translate('zh', EN, key, vars);

function wrap(node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, null, node),
        }),
      ),
    }),
  );
}

function tagWithTestId(html: string, testId: string): string {
  return html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
}

describe('composer-area notices are one card above the composer', () => {
  test('the machine setup prompt is a card with a bold title, a visible sentence and a secondary action', () => {
    const html = wrap(
      createElement(SetupPrompt, {
        step: { next: 'machine', models: { coordinator: true, tasks: true } },
        empty: false,
      }),
    );
    const card = tagWithTestId(html, 'setup-prompt');
    expect(card).toContain('data-variant="card"');
    expect(card).toContain('data-step="machine"');
    expect(card).toContain('bg-card');
    expect(html).not.toContain('data-slot="marker"');
    expect(tagWithTestId(html, 'setup-prompt-label')).toContain('font-semibold');
    expect(html).toContain('任务要在执行机上运行。添加一台电脑作为执行机后，等着的任务会自动开始。');
    const action = tagWithTestId(html, 'setup-prompt-action');
    expect(action).toContain('data-variant="secondary"');
    expect(action).not.toMatch(/\bunderline\b/);
  });

  test('an offline remote Runner states the fix in one sentence and puts the command on its own copyable line', () => {
    const remote = runnerStep(
      [{ displayName: 'build-box', online: false, kind: 'remote' }],
      'cairn start',
      zh,
    );
    expect(remote.title).toBe('build-box 离线');
    expect(remote.why).toBe('build-box 开机登录并联网后会自动重新上线。长时间未上线时，在它上面运行这条命令。');
    expect(remote.why).not.toContain('`');
    expect(remote.command).toBe('cairn start');

    const many = runnerStep(
      [
        { displayName: 'build-box', online: false },
        { displayName: 'studio-mac', online: false },
      ],
      'cairn start',
      zh,
    );
    expect(many.title).toBe('2 台执行机都离线');
    expect(many.why).toBe('执行机开机登录并联网后会自动重新上线。长时间未上线时，在其中一台上运行这条命令。');
    expect(many.command).toBe('cairn start');

    const html = wrap(
      createElement(ComposerNotice, {
        icon: Monitor,
        tone: 'waiting',
        title: remote.title,
        why: remote.why,
        command: remote.command,
      }),
    );
    expect(html).toContain('data-testid="composer-notice-command"');
    expect(html).toContain('$ cairn start');
    expect(html).toContain('data-testid="composer-notice-copy"');
    expect(html).toContain('复制');
  });

  test('a card reads title, then its actions, then the sentence and the command line', () => {
    const html = wrap(
      createElement(ComposerNotice, {
        icon: Monitor,
        tone: 'waiting',
        title: 'build-box 离线',
        why: '长时间未上线时，在它上面运行这条命令。',
        command: 'cairn start',
        detail: { raw: 'raw', lines: ['raw'] },
        actions: createElement('button', { type: 'button' }, '查看执行机'),
      }),
    );
    const order = ['build-box 离线', '查看执行机', '详情', '长时间未上线时', '$ cairn start'].map(
      (text) => html.indexOf(text),
    );
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test('a missing model source is a card above the composer with one filled action, not a bar in its place', () => {
    const html = wrap(
      createElement(SetupPrompt, {
        step: { next: 'models', models: { coordinator: false, tasks: false } },
        empty: false,
      }),
    );
    const card = tagWithTestId(html, 'setup-prompt');
    expect(card).toContain('data-variant="card"');
    expect(card).toContain('data-step="models"');
    expect(html).toContain('接入一个模型来源（订阅、API key 或本地模型）后，Coordinator 就能回复你。');
    const action = tagWithTestId(html, 'setup-prompt-action');
    expect(action).toContain('data-variant="secondary"');
    expect(action).toContain('/app/settings/routing');

    const coordinatorOnly = wrap(
      createElement(SetupPrompt, {
        step: { next: 'models', models: { coordinator: false, tasks: true } },
        empty: false,
      }),
    );
    expect(coordinatorOnly).toContain('给 Coordinator 选一个可用的模型后，它就能回复你。');
    expect(coordinatorOnly).toContain('选 Coordinator 模型');
  });

  test('a dismissable card closes from an icon button with an accessible name', () => {
    const html = wrap(
      createElement(ComposerNotice, {
        icon: Monitor,
        title: 'studio-mac 离线',
        why: '上线后自动继续。',
        onDismiss: () => {},
        dismissTestId: 'notice-close',
      }),
    );
    expect(tagWithTestId(html, 'notice-close')).toContain('aria-label="收起"');
  });

  test('every status notice above the composer is the same card, never a separator row', () => {
    const cases: [string, string, ReactNode][] = [
      [
        'ChiefOutageBanner',
        'chief-outage',
        createElement(ChiefOutageBanner, {
          outage: { reason: 'capacity', model: 'claude-sonnet-5', retryAt: Date.now() + 300_000 },
          onSettings: () => {},
        }),
      ],
      [
        'ChiefConnectionBanner',
        'connection-lost',
        createElement(() => ChiefConnectionBanner({ onRetry: () => {} })),
      ],
      [
        'QueueWaitCard',
        'chief-queue-wait-card',
        createElement(QueueWaitCard, {
          wait: { kind: 'machine-offline', machine: 'studio-mac', stepId: 'step-1' },
          onDismiss: () => {},
        }),
      ],
      [
        'TurnFailureCard',
        'chief-turn-error-card',
        createElement(TurnFailureCard, {
          error: { message: 'Upstream timed out' },
          runId: null,
          onRetry: () => {},
          onDismiss: () => {},
        }),
      ],
      [
        'QuotaNotice',
        'quota-notice',
        createElement(QuotaNotice, {
          infos: [
            {
              lane: 'Claude',
              kind: 'quota',
              kindText: '额度用完',
              modelId: 'claude-sonnet-5',
              probe: '15:30',
              probeAt: Date.now() + 600_000,
              count: 2,
            },
          ],
        }),
      ],
    ];
    for (const [name, testId, element] of cases) {
      const html = wrap(element);
      const card = tagWithTestId(html, testId);
      expect(card, name).toContain('data-variant="card"');
      expect(html, name).not.toContain('data-slot="marker"');
      expect(html, name).not.toContain('data-testid="info-tip"');
    }
  });

  test('the outage card says the reason in full and offers a model change as a button', () => {
    const html = wrap(
      createElement(ChiefOutageBanner, {
        outage: { reason: 'capacity', model: 'claude-sonnet-5', retryAt: null },
        onSettings: () => {},
      }),
    );
    expect(html).toContain('Coordinator 暂时不可用 · 恢复时间还不确定');
    expect(html).toContain(
      'Coordinator 用的模型 claude-sonnet-5 暂时过载，恢复时间还不确定。任务照常运行；你的消息已保存，恢复后按顺序处理。',
    );
    expect(html).toMatch(/data-variant="secondary"[^>]*aria-label="给 Coordinator 换模型"/);
  });

  test('the failed-turn card leads with one filled retry, keeps details inside the card and closes from an X', () => {
    const html = wrap(
      createElement(TurnFailureCard, {
        error: { message: 'Upstream timed out' },
        runId: null,
        onRetry: () => {},
        onDismiss: () => {},
      }),
    );
    const root = tagWithTestId(html, 'chief-turn-error-card');
    expect(root).toContain('data-tone="danger"');
    expect(root).toContain('aria-live="assertive"');
    expect(tagWithTestId(html, 'chief-turn-retry')).toContain('data-variant="primary"');
    expect(html).toContain('data-testid="failure-marker-detail"');
    const close = tagWithTestId(html, 'chief-turn-error-card-dismiss');
    expect(close).toContain('aria-label="收起"');
    expect(close).not.toMatch(/\bunderline\b/);
  });

  test('the queue-wait card says what to check and when the turn continues, with a secondary action', () => {
    const html = wrap(
      createElement(QueueWaitCard, {
        wait: { kind: 'machine-offline', machine: 'studio-mac', stepId: 'step-1' },
        onDismiss: () => {},
      }),
    );
    expect(html).toContain('执行机 studio-mac 离线');
    expect(html).toContain(
      '这一步要在执行机上运行，但它当前离线。确认电脑已开机、Cairn 正在运行，执行机上线后本轮会自动继续。',
    );
    expect(html).toMatch(/data-variant="secondary"[^>]*>查看执行机/);
    expect(tagWithTestId(html, 'chief-queue-wait-card-dismiss')).toContain('aria-label="收起"');
  });
});
