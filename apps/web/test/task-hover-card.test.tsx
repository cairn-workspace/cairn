import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  MachineIdentityContext,
  type NamedMachine,
} from '../src/components/machine-identity-context.js';
import { TaskGlyph } from '../src/detail/segments.js';
import {
  createWarmHoverCardController,
  dismissTaskHoverCard,
  TaskHoverCardBody,
} from '../src/detail/task-hover-card.js';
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

afterEach(() => {
  vi.useRealTimers();
});

describe('TaskHoverCardBody and task hover motion CSS', () => {
  test('renders cohesive working tint badge, shimmer, compact meta labels, and no bottom action bar', () => {
    const html = renderCard(
      <TaskHoverCardBody
        label="关闭并移除工作区边界检查与相关拦截"
        phase="building"
        phaseAt={Date.now() - 3 * 60_000}
        projectName="Cairn"
        execution={{
          runtime: 'antigravity',
          modelId: 'gemini-4-neon',
          provider: 'antigravity',
          machineId: 'm-mac',
        }}
        waitNotice={null}
      />,
    );
    const statusMatch = /data-slot="task-ref-status" class="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(statusMatch).toContain('bg-tint-working');
    expect(statusMatch).toContain('text-tint-working-ink');
    expect(statusMatch).not.toContain('text-running');
    expect(html).toContain('i2-running-arc');
    expect(html).toContain('shimmer');
    expect(html).toContain('执行中');
    expect(html).toContain('data-slot="task-ref-age"');
    expect(html).toContain('data-slot="task-ref-model"');
    expect(html).toContain('Gemini 4 Neon');
    expect(html).toContain('data-slot="task-ref-harness"');
    expect(html).toContain('>环境<');
    expect(html).toContain('Antigravity');
    expect(html).toContain('data-slot="task-ref-machine"');
    expect(html).toContain('>执行机<');
    expect(html).toContain('Ian’s Mac mini');
    expect(html).toContain('data-slot="task-ref-project"');
    expect(html).toContain('Cairn');
    expect(html).not.toContain('运行环境');
    expect(html).not.toContain('所在执行机');
    expect(html).not.toContain('data-slot="separator"');
    expect(html).not.toContain('打开任务');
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
        statusGlyph={createElement(TaskGlyph, {
          phase: 'waiting_merge',
          className: 'size-3.5 shrink-0',
        })}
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
        statusGlyph={createElement(TaskGlyph, { phase: 'failed', className: 'size-3.5 shrink-0' })}
      />,
    );
    expect(failedHtml).toContain('data-slot="task-ref-failure"');
    expect(failedHtml).toContain('所选模型不可用，请更换模型后重试');
    expect(failedHtml).toContain('tw-dev · 离线');

    const now = 1_700_000_600_000;
    const customAgeHtml = renderCard(
      <TaskHoverCardBody
        label="验证时间与默认图标回退"
        phase="building"
        phaseAt={now - 5 * 60_000}
        now={now}
        projectName="FallbackProj"
      />,
    );
    expect(customAgeHtml).toContain('i2-running-arc');
    expect(customAgeHtml).toContain('5 分钟前');
    expect(customAgeHtml).toContain('FallbackProj');

    const doneHtml = renderCard(
      <TaskHoverCardBody
        label="统一回复气泡字体与排版间距"
        phase="done"
        ageText="刚刚"
        waitNotice={null}
        statusGlyph={createElement(TaskGlyph, { phase: 'done', className: 'size-3.5 shrink-0' })}
      />,
    );
    expect(doneHtml).toContain('已完成');
    expect(doneHtml).toContain('刚刚');
    expect(doneHtml).not.toContain('data-slot="task-ref-failure"');
    expect(doneHtml).not.toContain('data-slot="task-ref-waits"');
  });

  test('TaskRow reuses unified TaskHoverCard without legacy task-row-tooltip and app.css defines directional motion', () => {
    const taskRowSrc = readFileSync(resolve(WEB_ROOT, 'src/components/thread/task-row.tsx'), 'utf8');
    expect(taskRowSrc).toContain('TaskHoverCard');
    expect(taskRowSrc).toContain('dismissTaskHoverCard');
    expect(taskRowSrc).not.toContain('task-row-tooltip');
    expect(taskRowSrc).not.toContain('TooltipContent');

    const hoverCardSrc = readFileSync(resolve(WEB_ROOT, 'src/detail/task-hover-card.tsx'), 'utf8');
    expect(hoverCardSrc).toContain('w-66');
    expect(hoverCardSrc).not.toContain('hover.root.open &&');
    expect(hoverCardSrc).not.toContain('打开任务');

    const appCss = readFileSync(resolve(WEB_ROOT, 'src/styles/app.css'), 'utf8');
    const hlRule = /\[data-slot="task-mention"\]\[data-hl\]\s*\{[^}]*\}/.exec(appCss)?.[0] ?? '';
    expect(hlRule).toContain('text-decoration: none;');
    expect(hlRule).toContain('box-shadow: var(--edge-ring);');
    expect(hlRule).not.toContain('text-decoration: underline');
    expect(appCss).toContain('@keyframes task-hover-card-in');
    expect(appCss).toContain('@keyframes task-hover-item-in');
    expect(appCss).toContain('[data-slot="popover-content"][data-task-hover-card]');
    expect(appCss).toContain('[data-slot="popover-content"][data-task-hover-card][data-open]:not([data-closed])');
    expect(appCss).toContain('[data-slot="popover-content"][data-task-hover-card][data-closed]');
    expect(appCss).toContain('[data-slot="popover-content"][data-task-hover-card][data-side="left"]');
    expect(appCss).toContain('[data-slot="popover-content"][data-task-hover-card][data-side="right"]');
  });
});

describe('createWarmHoverCardController', () => {
  test('waits 200ms on cold hover and cancels when pointer leaves early', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const states: boolean[] = [];
    const ctrl = createWarmHoverCardController((next) => states.push(next));

    ctrl.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(199);
    expect(states).toEqual([]);
    ctrl.onPointerLeave();
    vi.advanceTimersByTime(500);
    expect(states).toEqual([]);

    ctrl.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(states).toEqual([true]);
    ctrl.dispose();
  });

  test('opens immediately within 600ms warm window and resets to 200ms afterward', () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const states: boolean[] = [];
    const ctrl = createWarmHoverCardController((next) => states.push(next));

    ctrl.onOpenChange(true);
    vi.advanceTimersByTime(200);
    ctrl.onOpenChange(false);
    expect(states).toEqual([true, false]);

    vi.advanceTimersByTime(300);
    ctrl.onOpenChange(true);
    expect(states).toEqual([true, false, true]);
    ctrl.onOpenChange(false);

    vi.advanceTimersByTime(700);
    ctrl.onOpenChange(true);
    expect(states).toEqual([true, false, true, false]);
    vi.advanceTimersByTime(200);
    expect(states).toEqual([true, false, true, false, true]);
    ctrl.dispose();
  });

  test('closes previous active card immediately when switching to an adjacent card', () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    let openA = false;
    let openB = false;
    const cardA = createWarmHoverCardController((v) => {
      openA = v;
    });
    const cardB = createWarmHoverCardController((v) => {
      openB = v;
    });

    cardA.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(openA).toBe(true);
    expect(openB).toBe(false);

    cardB.onOpenChange(true, { reason: 'trigger-hover' });
    expect(openA).toBe(false);
    expect(openB).toBe(true);

    cardA.dispose();
    cardB.dispose();
  });

  test('cancels trigger-press open attempts, closes open cards, and disposes cleanly', () => {
    vi.useFakeTimers();
    vi.setSystemTime(40_000);
    let open = false;
    const ctrl = createWarmHoverCardController((v) => {
      open = v;
    });
    const cancel = vi.fn();

    ctrl.onOpenChange(true, { reason: 'trigger-hover' });
    ctrl.onOpenChange(true, { reason: 'trigger-press', cancel });
    expect(cancel).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(open).toBe(false);

    vi.advanceTimersByTime(1000);
    ctrl.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(open).toBe(true);

    ctrl.onOpenChange(true, { reason: 'trigger-press', cancel });
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(open).toBe(false);

    ctrl.onOpenChange(true, { reason: 'trigger-hover' });
    ctrl.dispose();
    vi.advanceTimersByTime(500);
    expect(open).toBe(false);
  });

  test('suppresses neighbor hover triggered during panel layout shift after click and resets warm window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    let openA = false;
    let openB = false;
    const cardA = createWarmHoverCardController((v) => {
      openA = v;
    });
    const cardB = createWarmHoverCardController((v) => {
      openB = v;
    });
    const cancel = vi.fn();

    cardA.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(openA).toBe(true);

    cardA.onClick();
    expect(openA).toBe(false);

    vi.advanceTimersByTime(200);
    cardB.onOpenChange(true, { reason: 'trigger-hover', cancel });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(openB).toBe(false);

    vi.advanceTimersByTime(300);
    cardB.onOpenChange(true, { reason: 'trigger-hover', cancel });
    expect(openB).toBe(false);
    vi.advanceTimersByTime(200);
    expect(openB).toBe(true);

    cardA.dispose();
    cardB.dispose();
  });

  test('closes open card on pointer leave while keeping 600ms warm window, dismisses on scroll with cooldown, and propagates escape', () => {
    vi.useFakeTimers();
    vi.setSystemTime(60_000);
    let openA = false;
    let openB = false;
    const cardA = createWarmHoverCardController((v) => {
      openA = v;
    });
    const cardB = createWarmHoverCardController((v) => {
      openB = v;
    });
    const allowPropagation = vi.fn();
    const cancel = vi.fn();

    cardA.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(openA).toBe(true);

    cardA.onPointerLeave();
    expect(openA).toBe(false);

    vi.advanceTimersByTime(200);
    cardB.onOpenChange(true, { reason: 'trigger-hover' });
    expect(openB).toBe(true);

    cardB.onOpenChange(false, { reason: 'escape-key', allowPropagation });
    expect(allowPropagation).toHaveBeenCalledTimes(1);
    expect(openB).toBe(false);

    vi.advanceTimersByTime(700);
    cardA.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(openA).toBe(true);

    cardA.onScroll();
    expect(openA).toBe(false);

    vi.advanceTimersByTime(100);
    cardB.onOpenChange(true, { reason: 'trigger-hover', cancel });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(openB).toBe(false);

    vi.advanceTimersByTime(200);
    cardB.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(200);
    expect(openB).toBe(true);

    dismissTaskHoverCard();
    expect(openB).toBe(false);

    vi.advanceTimersByTime(500);
    cardA.onOpenChange(true, { reason: 'trigger-hover' });
    vi.advanceTimersByTime(100);
    cardA.onScroll();
    vi.advanceTimersByTime(300);
    expect(openA).toBe(false);

    cardA.dispose();
    cardB.dispose();
  });
});
