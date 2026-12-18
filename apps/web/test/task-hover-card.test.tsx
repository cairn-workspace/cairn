import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { MachineIdentityContext, type NamedMachine } from '../src/components/machine-identity-context.js';
import { StatusGlyph } from '../src/components/status-glyph.js';
import { TaskHoverCardBody } from '../src/detail/task-hover-card.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB_ROOT = resolve(import.meta.dirname, '..');

function renderCard(node: ReactNode): string {
  const machines: NamedMachine[] = [
    {
      id: 'm-mac',
      displayName: 'Ian’s Mac mini',
      online: true,
      capabilities: { osPlatform: 'darwin', arch: 'arm64' },
    },
    {
      id: 'm-dev',
      displayName: 'tw-dev',
      online: false,
      capabilities: { osPlatform: 'linux', osDistribution: 'ubuntu', arch: 'x64' },
    },
  ];
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/app']}>
        <I18nProvider initialLocale="zh">
          <MachineIdentityContext.Provider value={machines}>{node}</MachineIdentityContext.Provider>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('TaskHoverCardBody and task hover motion CSS', () => {
  test('renders animated status, shimmer, and structured metadata for a running task', () => {
    const html = renderCard(
      <TaskHoverCardBody
        label="关闭并移除工作区边界检查与相关拦截"
        phase="building"
        phaseAt={Date.now() - 3 * 60_000}
        execution={{
          runtime: 'antigravity',
          modelId: 'gemini-4-neon',
          provider: 'antigravity',
          machineId: 'm-mac',
        }}
        waitNotice={null}
        statusGlyph={createElement(StatusGlyph, { kind: 'working', className: 'size-3.5 shrink-0' })}
        statusInk="text-tint-working-ink"
      />,
    );
    expect(html).toContain('data-slot="task-ref-status"');
    expect(html).toContain('i2-running-arc');
    expect(html).toContain('shimmer');
    expect(html).toContain('执行中');
    expect(html).toContain('data-slot="task-ref-age"');
    expect(html).toContain('data-slot="task-ref-model"');
    expect(html).toContain('Gemini 4 Neon');
    expect(html).toContain('data-slot="task-ref-harness"');
    expect(html).toContain('Antigravity');
    expect(html).toContain('data-slot="task-ref-machine"');
    expect(html).toContain('Ian’s Mac mini');
    expect(html).toContain('打开任务');
  });

  test('renders waiting_merge callout and breathing glyph', () => {
    const html = renderCard(
      <TaskHoverCardBody
        label="探讨 macOS 桌面端窗口无法拖动的问题"
        phase="waiting_merge"
        phaseAt={Date.now() - 5 * 60_000}
        execution={{
          runtime: 'codebuddy',
          modelId: 'hy4flash-free',
          provider: 'codebuddy',
          machineId: 'm-mac',
        }}
        waitNotice={null}
        statusGlyph={createElement(StatusGlyph, { kind: 'attention', className: 'size-3.5 shrink-0' })}
        statusInk="text-tint-wait-ink"
      />,
    );
    expect(html).toContain('i2-waiting-breathe');
    expect(html).toContain('待合并');
    expect(html).toContain('data-slot="task-ref-waits"');
    expect(html).toContain('代码改动已就绪，待合并');
    expect(html).toContain('CodeBuddy');
  });

  test('renders failure banner and offline machine context for failed and done tasks', () => {
    const failedHtml = renderCard(
      <TaskHoverCardBody
        label="排查并修复发消息时界面一闪一闪的问题"
        phase="failed"
        phaseAt={Date.now() - 12 * 60_000}
        failureCause="所选模型不可用，请更换模型后重试"
        execution={{
          runtime: 'pi',
          modelId: 'deepseek-reasoner',
          provider: 'deepseek',
          machineId: 'm-dev',
        }}
        waitingOn={{ on: 'machine', retryAt: null, waitingFor: { machineId: 'm-dev', name: 'tw-dev' } }}
        waitNotice={null}
        statusGlyph={createElement(StatusGlyph, { kind: 'failed', className: 'size-3.5 shrink-0' })}
        statusInk="text-tint-fail-ink"
      />,
    );
    expect(failedHtml).toContain('data-slot="task-ref-failure"');
    expect(failedHtml).toContain('所选模型不可用，请更换模型后重试');
    expect(failedHtml).toContain('tw-dev');

    const doneHtml = renderCard(
      <TaskHoverCardBody
        label="统一回复气泡字体与排版间距"
        phase="done"
        phaseAt={Date.now() - 25 * 60_000}
        waitNotice={null}
        statusGlyph={createElement(StatusGlyph, { kind: 'done', className: 'size-3.5 shrink-0' })}
        statusInk="text-tint-quiet-ink"
      />,
    );
    expect(doneHtml).toContain('已完成');
    expect(doneHtml).not.toContain('data-slot="task-ref-failure"');
    expect(doneHtml).not.toContain('data-slot="task-ref-waits"');
  });

  test('app.css defines card stagger motion and removes task-mention underline on highlight', () => {
    const appCss = readFileSync(resolve(WEB_ROOT, 'src/styles/app.css'), 'utf8');
    const hlRule = /\[data-slot="task-mention"\]\[data-hl\]\s*\{[^}]*\}/.exec(appCss)?.[0] ?? '';
    expect(hlRule).toContain('text-decoration: none;');
    expect(hlRule).toContain('box-shadow: var(--edge-ring);');
    expect(hlRule).not.toContain('text-decoration: underline');
    expect(appCss).toContain('@keyframes task-hover-card-in');
    expect(appCss).toContain('@keyframes task-hover-item-in');
    expect(appCss).toContain('[data-slot="popover-content"][data-task-hover-card]');
  });
});
