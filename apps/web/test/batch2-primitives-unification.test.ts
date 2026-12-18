import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CircleAlert } from 'lucide-react';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { ApprovalCard } from '../src/chief/approval-card.js';
import { OwnBrowserSetupCard } from '../src/chief/own-browser-setup-card.js';
import { QuestionCard } from '../src/chief/question-card.js';
import { QuickReplies } from '../src/chief/quick-replies.js';
import { SecretRequestCard } from '../src/chief/secret-request-card.js';
import { taskStatus } from '../src/phase.js';
import { TakeoverCard } from '../src/chief/takeover-card.js';
import { TurnFailureCard } from '../src/chief/turn-failure.js';
import {
  FilterPicker,
  PICKER_TRIGGER_CLS,
  PICKER_TRIGGER_GHOST_CLS,
} from '../src/components/filter-picker.js';
import { NoticeBanner } from '../src/components/notice-banner.js';
import { SegmentedRadio, SegmentedTabs } from '../src/components/segmented.js';
import { ModelPicker } from '../src/components/settings/model-picker.js';
import { SETTINGS_SELECT_TRIGGER_CLS } from '../src/components/settings-list.js';
import { ToggleSwitch } from '../src/components/toggle-switch.js';
import { Bubble } from '../src/components/ui/bubble.js';
import { buttonVariants } from '../src/components/ui/button.js';
import { Checkbox } from '../src/components/ui/checkbox.js';
import { Input } from '../src/components/ui/input.js';
import { Kbd } from '../src/components/ui/kbd.js';
import { MENU_INDICATOR_CLS, MENU_ITEM_CLS } from '../src/components/ui/menu.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { Select, SelectTrigger, SelectValue } from '../src/components/ui/select.js';
import { StatusChip, type StatusTone } from '../src/components/ui/status-chip.js';
import { Switch } from '../src/components/ui/switch.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { TaskWord, TodoGlanceContext, taskStatusInk } from '../src/detail/segments.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ThinkingLevelSelect } from '../src/resources/thinking-level-select.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');
const readSrc = (relPath: string) => readFileSync(resolve(WEB_SRC, relPath), 'utf8');

function renderWithApp(node: ReactNode, locale: 'zh' | 'en' = 'zh'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        LiveDataContext.Provider,
        {
          value: {
            live: false,
            teamId: 't1',
            userName: '我',
            user: { displayName: '我', avatarUrl: null },
            instanceQuery: undefined,
          },
        },
        createElement(
          MemoryRouter,
          null,
          createElement(I18nProvider, {
            initialLocale: locale,
            children: createElement(
              TooltipProvider,
              null,
              createElement(
                MessageScrollerProvider,
                null,
                createElement(MessageScroller, null, node),
              ),
            ),
          }),
        ),
      ),
    ),
  );
}

describe('P1-01: unified dropdown and select trigger skins', () => {
  test('SelectTrigger uses tonal radius-control skin for both default and sm sizes without rounded-full or legacy ring-2', () => {
    const defaultHtml = renderWithApp(
      createElement(
        Select,
        { value: 'zh' },
        createElement(SelectTrigger, null, createElement(SelectValue, null, '中文')),
      ),
    );
    const smHtml = renderWithApp(
      createElement(
        Select,
        { value: 'zh' },
        createElement(SelectTrigger, { size: 'sm' }, createElement(SelectValue, null, '中文')),
      ),
    );
    const ghostHtml = renderWithApp(
      createElement(
        Select,
        { value: 'high' },
        createElement(
          SelectTrigger,
          { variant: 'ghost' },
          createElement(SelectValue, null, 'High'),
        ),
      ),
    );

    for (const html of [defaultHtml, smHtml]) {
      expect(html).toContain('rounded-(--radius-control)');
      expect(html).toContain('border-0');
      expect(html).toContain('border-transparent');
      expect(html).toContain('bg-tonal');
      expect(html).not.toContain('data-[size=sm]:rounded-full');
      expect(html).not.toContain('aria-invalid:ring-2');
    }
    expect(ghostHtml).toContain('bg-transparent');
    expect(ghostHtml).toContain('border-0');
    expect(ghostHtml).toContain('border-transparent');
  });

  test('FilterPicker, ModelPicker, ThinkingLevelSelect, and SETTINGS_SELECT_TRIGGER_CLS share unified tonal/ghost skins', () => {
    expect(PICKER_TRIGGER_CLS).toContain('bg-tonal');
    expect(PICKER_TRIGGER_CLS).toContain('border-0 border-transparent');
    expect(PICKER_TRIGGER_CLS).toContain('rounded-(--radius-control)');
    expect(PICKER_TRIGGER_CLS).toContain('pointer-coarse:before:h-11');
    expect(PICKER_TRIGGER_GHOST_CLS).toContain('bg-transparent');
    expect(PICKER_TRIGGER_GHOST_CLS).toContain('border-0 border-transparent');
    expect(SETTINGS_SELECT_TRIGGER_CLS).toContain('border-0 border-transparent');

    const pickerHtml = renderWithApp(
      createElement(FilterPicker, {
        options: [{ value: 'a', label: 'Alpha' }],
        value: 'a',
        onPick: () => {},
        label: 'Pick',
        placeholder: 'Search',
        noun: 'item',
        countLabel: (n) => `${n}`,
      }),
    );
    expect(pickerHtml).toContain('bg-tonal');
    expect(pickerHtml).toContain('border-0');
    expect(pickerHtml).toContain('border-transparent');

    const modelHtml = renderWithApp(
      createElement(ModelPicker, {
        use: 'coordinator',
        rule: { provider: 'anthropic', modelId: 'claude-sonnet-5' },
        options: [
          {
            provider: 'anthropic',
            providerLabel: 'Anthropic',
            runtime: 'claude',
            modelId: 'claude-sonnet-5',
            modelName: 'Claude Sonnet 5',
          },
        ],
        onPick: () => {},
      }),
    );
    expect(modelHtml).toContain('routing-rule-model-select');
    expect(modelHtml).toContain('bg-tonal');
    expect(modelHtml).not.toContain('max-sm:h-7');

    const thinkingHtml = renderWithApp(
      createElement(ThinkingLevelSelect, {
        levels: ['low', 'high'],
        resolvesTo: 'high',
        value: 'high',
        onChange: () => {},
        label: 'Thinking',
        className: '',
      }),
    );
    expect(thinkingHtml).toContain('data-variant="ghost"');
    expect(thinkingHtml).toContain('bg-transparent');
    expect(thinkingHtml).not.toContain('max-sm:h-7');
  });

  test('ProjectNew, ScheduleDialog, and ScheduleFields do not override pickers with FORM_CONTROL_CLS', () => {
    const projectNew = readSrc('pages/project-new-page.tsx');
    const scheduleDialog = readSrc('schedules/schedule-dialog.tsx');
    const scheduleFields = readSrc('schedules/schedule-fields.tsx');
    const datePicker = readSrc('components/date-picker.tsx');
    expect(projectNew).not.toContain("triggerClassName={cn(FORM_CONTROL_CLS, 'w-full')}");
    expect(scheduleDialog).not.toContain('FORM_CONTROL_CLS');
    expect(scheduleFields).not.toMatch(/<DatePicker[^>]*FORM_CONTROL_CLS/);
    expect(datePicker).toContain('text-content-secondary');
  });
});

describe('P1-02: running indicator convergence and semantic StatusChip', () => {
  test('shadcn.css defines opaque --tint-running in dark and light and registers --color-tint-running', () => {
    const shadcn = readSrc('styles/shadcn.css');
    expect(shadcn).toContain('--color-tint-running: var(--tint-running);');
    expect(shadcn).toContain('--tint-running: #162b1c;');
    expect(shadcn).toContain('--tint-running: #e3f3e8;');
    expect(shadcn).toContain('--mark-running-fill: color-mix(in srgb, var(--running) 24%, transparent);');
  });

  test('StatusChip renders semantic opaque tints across all 5 tones including running and quiet neutral done dot', () => {
    const expectedPill: Record<StatusTone, [string, string]> = {
      idle: ['bg-tint-quiet', 'text-tint-quiet-ink'],
      running: ['bg-tint-running', 'text-running'],
      confirm: ['bg-tint-wait', 'text-tint-wait-ink'],
      done: ['bg-tint-quiet', 'text-tint-quiet-ink'],
      failed: ['bg-tint-fail', 'text-tint-fail-ink'],
    };

    for (const [tone, [bg, fg]] of Object.entries(expectedPill) as [
      StatusTone,
      [string, string],
    ][]) {
      const pill = renderWithApp(createElement(StatusChip, { tone, children: tone }));
      expect(pill, tone).toContain(`data-tone="${tone}"`);
      expect(pill, tone).toContain(bg);
      expect(pill, tone).toContain(fg);
      expect(pill, tone).not.toContain('bg-secondary');
    }

    const doneInline = renderWithApp(
      createElement(StatusChip, { tone: 'done', variant: 'inline', children: 'Done' }),
    );
    expect(doneInline).toContain('bg-content-secondary');
    expect(doneInline).not.toContain('diff-add-fg');

    const runningInline = renderWithApp(
      createElement(StatusChip, { tone: 'running', variant: 'inline', children: 'Running' }),
    );
    expect(runningInline).toContain('text-running');
    expect(runningInline).toContain('bg-running');
  });

  test('running indicators converge to --running across TaskWord, sidebar, tasks panel, app.css, and task stream', () => {
    expect(taskStatusInk('building')).toBe('text-running');
    const glances = new Map([['t-run', { phase: 'building' as const, title: 'Run check' }]]);
    const wordHtml = renderWithApp(
      createElement(
        TodoGlanceContext.Provider,
        { value: glances },
        createElement(TaskWord, { todoId: 't-run', label: 'Run check', href: '/app?thread=t-run' }),
      ),
    );
    expect(wordHtml).toContain('text-running');

    const sidebarProject = readSrc('components/shell/sidebar-project.tsx');
    expect(sidebarProject).toContain("waiting != null ? 'bg-(--card-button)' : 'bg-running'");
    expect(sidebarProject).toContain('<RingSpinner className="size-3.5 text-running" />');

    const appCss = readSrc('styles/app.css');
    expect(appCss).toMatch(/\[data-mark="running"\]\s*\{[^}]*border-color:\s*var\(--running\);/);

    const tasksPanel = readSrc('board/tasks-panel.tsx');
    expect(tasksPanel).toContain('<RingSpinner className="size-4 text-running" />');

    const taskStream = readSrc('board/task-stream-view.tsx');
    expect(taskStream).toContain("tone: 'running'");
    expect(taskStream).toContain('taskStatus(todo.phase).tone');
    expect(taskStatus('building').tone).toBe('running');
  });
});

describe('P1-03: core primitives, z-index ladder, touch targets, switch, toaster, segmented, and tooltip', () => {
  test('z-index ladder strictly orders tooltip > popover > alert > dialog > panel-max', () => {
    const shadcn = readSrc('styles/shadcn.css');
    const zOf = (name: string) => {
      const m = shadcn.match(new RegExp(`--${name}:\\s*(\\d+);`));
      return Number(m?.[1] ?? Number.NaN);
    };
    expect(zOf('z-panel-max')).toBeGreaterThan(zOf('z-narrow-chrome'));
    expect(zOf('z-dialog')).toBeGreaterThan(zOf('z-panel-max'));
    expect(zOf('z-alert')).toBeGreaterThan(zOf('z-dialog'));
    expect(zOf('z-popover')).toBeGreaterThan(zOf('z-alert'));
    expect(zOf('z-tooltip')).toBeGreaterThan(zOf('z-popover'));
    expect(zOf('z-gate')).toBeGreaterThan(zOf('z-tooltip'));

    expect(readSrc('components/ui/tooltip.tsx')).toContain('z-(--z-tooltip)');
    expect(readSrc('components/ui/popover.tsx')).toContain('z-(--z-popover)');
    expect(readSrc('components/ui/select.tsx')).toContain('z-(--z-popover)');
    expect(readSrc('components/filter-picker.tsx')).toContain('z-(--z-popover)');
    expect(readSrc('components/ui/alert-dialog-shell.tsx')).toContain('var(--z-alert)');
    expect(readSrc('components/side-panel.tsx')).toContain('z-(--z-panel-max)');
  });

  test('Button, Menu, Input, Checkbox, Switch, ToggleSwitch, Kbd, and Bubble meet P1-03 primitive contracts', () => {
    const iconSm = buttonVariants({ variant: 'ghost', size: 'icon-sm' });
    expect(iconSm).toContain("[&_svg:not([class*='size-'])]:size-4");
    expect(iconSm).toContain('pointer-coarse:before:min-h-11');
    expect(iconSm).toContain('pointer-coarse:before:min-w-11');

    const defaultBtn = buttonVariants({ variant: 'secondary', size: 'default' });
    expect(defaultBtn).toContain('text-ui');
    expect(defaultBtn).not.toContain('pointer-coarse:h-11');

    expect(MENU_ITEM_CLS).not.toContain('size-4.5');
    expect(MENU_INDICATOR_CLS).not.toContain('size-4.5');

    const inputHtml = renderWithApp(createElement(Input, { 'aria-label': 'Name' }));
    expect(inputHtml).toContain('text-ui');
    expect(inputHtml).toContain('pointer-coarse:h-11');

    const checkboxHtml = renderWithApp(createElement(Checkbox, { 'aria-label': 'Agree' }));
    expect(checkboxHtml).toContain('pointer-coarse:after:size-11');

    const switchHtml = renderWithApp(createElement(Switch, { 'aria-label': 'Enable' }));
    const toggleHtml = renderWithApp(createElement(ToggleSwitch, { 'aria-label': 'Enable' }));
    expect(switchHtml).toContain('bg-(--switch-on)');
    expect(switchHtml).toContain('bg-(--switch-off)');
    expect(switchHtml).toContain('pointer-coarse:after:-inset-y-3');
    expect(switchHtml).toContain('data-[size=sm]:pointer-coarse:after:-inset-y-3.5');
    expect(toggleHtml).toBe(switchHtml);
    expect(readSrc('components/toggle-switch.tsx')).not.toContain('!');

    const inputGroupSrc = readSrc('components/ui/input-group.tsx');
    expect(inputGroupSrc).toContain('pointer-coarse:h-11');
    expect(inputGroupSrc).toContain('h-full pointer-coarse:h-full');
    expect(readSrc('chief/question-card.tsx')).toContain('pointer-coarse:h-7');
    expect(readSrc('components/ui/search-field.tsx')).toContain('h-full pointer-coarse:h-full');

    const kbdHtml = renderWithApp(createElement(Kbd, null, 'K'));
    expect(kbdHtml).toContain('rounded-(--radius-mark)');

    const destructiveBubbleHtml = renderWithApp(
      createElement(Bubble, { variant: 'destructive' }, 'Failed'),
    );
    expect(destructiveBubbleHtml).toContain('bg-tint-fail');
    expect(destructiveBubbleHtml).toContain('text-tint-fail-ink');
    expect(destructiveBubbleHtml).not.toContain('bg-destructive/10');
  });

  test('Toaster defaults error and action toasts to Infinity and TooltipProvider defaults delay to 500ms', () => {
    const toaster = readSrc('components/ui/toaster.tsx');
    expect(toaster).toContain('Number.POSITIVE_INFINITY');
    expect(toaster).toContain("kind === 'error' || data?.action !== undefined");
    expect(toaster).toContain('pointer-coarse:h-11!');
    expect(toaster).toContain('pointer-coarse:size-11!');

    const tooltip = readSrc('components/ui/tooltip.tsx');
    expect(tooltip).toContain('delay = 500');
    expect(readSrc('chief/chief-root.tsx')).toContain('<TooltipProvider delay={500}>');
    expect(readSrc('design/main.tsx')).toContain('<TooltipProvider delay={500}>');
  });

  test('SegmentedTabs uses transform translate3d and distributes w-full options evenly with flex-1', () => {
    const segmentedSrc = readSrc('components/segmented.tsx');
    expect(segmentedSrc).toContain(
      '[transform:translate3d(var(--active-tab-left),var(--active-tab-top),0)]',
    );
    expect(segmentedSrc).toContain('transition-[transform,width,height]');
    expect(segmentedSrc).not.toContain('top-(--active-tab-top)');

    const tabsHtml = renderWithApp(
      createElement(SegmentedTabs, {
        value: 'dark',
        onChange: () => {},
        className: 'w-full',
        options: [
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Light' },
        ],
      }),
    );
    expect(tabsHtml).toContain('flex-1');

    const radioHtml = renderWithApp(
      createElement(SegmentedRadio, {
        label: 'Theme',
        value: 'dark',
        onChange: () => {},
        className: 'w-full',
        options: [
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Light' },
        ],
      }),
    );
    expect(radioHtml).toContain('flex-1');
  });
});

describe('P1-04: unified waiting cards, quick replies, message meta, and chief conversation', () => {
  test('NoticeBanner and QuestionCard share L1 Quiet Stone material and amber waiting icon', () => {
    const bannerHtml = renderWithApp(
      createElement(NoticeBanner, {
        tone: 'waiting',
        icon: CircleAlert,
        title: 'Waiting',
      }),
    );
    expect(bannerHtml).toContain('rounded-(--radius-card)');
    expect(bannerHtml).toContain('bg-card');
    expect(bannerHtml).toContain('border-border');
    expect(bannerHtml).toContain('shadow-(--e1)');
    expect(bannerHtml).toContain('text-(--waiting-ink)');
    expect(bannerHtml).not.toContain('inset-ring-1');

    const qHtml = renderWithApp(
      createElement(QuestionCard, {
        item: {
          kind: 'question',
          id: 'q1',
          requestId: 'q1',
          status: 'pending',
          questions: [
            {
              header: 'Step',
              question: 'Pick one',
              multiSelect: true,
              options: [{ label: 'Option A' }],
            },
          ],
          answers: null,
        },
        onAnswer: () => {},
      }),
    );
    expect(qHtml).toContain('bg-card');
    expect(qHtml).toContain('border-border');
    expect(qHtml).toContain('shadow-(--e1)');
    expect(qHtml).toContain('rounded-(--radius-mark)');
  });

  test('TakeoverCard and OwnBrowserSetupCard render on NoticeBanner with primary CTA and no MessageBubble', () => {
    const takeoverHtml = renderWithApp(
      createElement(TakeoverCard, {
        item: {
          kind: 'takeover',
          id: 'tk-1',
          reason: 'Sign in',
          startedAt: Date.now(),
          endedAt: null,
          outcome: 'waiting',
        },
      }),
    );
    expect(takeoverHtml).toContain('bg-card');
    expect(takeoverHtml).toContain('shadow-(--e1)');
    expect(takeoverHtml).toContain('text-(--waiting-ink)');
    expect(takeoverHtml).toContain('data-variant="primary"');
    expect(takeoverHtml).not.toContain('data-slot="message-bubble"');

    const setupHtml = renderWithApp(
      createElement(OwnBrowserSetupCard, {
        item: {
          kind: 'own-browser-setup',
          id: 'ob-1',
          setup: { state: 'not-connected' },
        },
      }),
    );
    expect(setupHtml).toContain('bg-card');
    expect(setupHtml).toContain('shadow-(--e1)');
    expect(setupHtml).toContain('text-(--waiting-ink)');
    expect(setupHtml).toContain('data-variant="primary"');
    expect(setupHtml).not.toContain('data-slot="message-bubble"');
  });

  test('ApprovalCard excludes allow-session and supports disabled action; SecretRequestCard disables empty Save and includes visibility toggle', () => {
    const approvalChoiceSrc = readFileSync(
      resolve(import.meta.dirname, '../../../packages/shared/src/i18n/approval-choice.ts'),
      'utf8',
    );
    expect(approvalChoiceSrc).not.toContain('allow-session');
    expect(readSrc('chief/approval-card.tsx')).not.toContain('allow-session');
    expect(readSrc('chief/approval-card.tsx')).not.toContain('min-w-20');

    const approvalHtml = renderWithApp(
      createElement(ApprovalCard, {
        card: {
          kind: 'other',
          title: 'Confirm',
          context: null,
          preview: null,
          mono: false,
          note: null,
          details: [],
        },
        actions: [
          { label: 'Allow', testId: 'act-allow', disabled: true, onClick: () => {} },
          { label: 'Cancel', testId: 'act-cancel', onClick: () => {} },
        ],
      }),
    );
    expect(approvalHtml).toMatch(/disabled=""[^>]*data-testid="act-allow"|data-testid="act-allow"[^>]*disabled=""/);

    const secretHtml = renderWithApp(
      createElement(SecretRequestCard, {
        item: {
          kind: 'secret-request',
          id: 'sr-1',
          name: 'OPENAI_API_KEY',
          description: 'API key',
          scope: 'team',
          projectId: null,
          outcome: 'waiting',
        },
      }),
    );
    expect(secretHtml).toContain('data-testid="chief-secret-request-toggle-visibility"');
    expect(secretHtml).toContain('data-slot="input-group"');
    expect(secretHtml).toMatch(
      /disabled=""[^>]*data-testid="chief-secret-request-save"|data-testid="chief-secret-request-save"[^>]*disabled=""/,
    );
  });

  test('TurnFailureCard right-places primary CTA after secondary action and stabilizes retry width', () => {
    const html = renderWithApp(
      createElement(TurnFailureCard, {
        error: {
          message: 'Coordinator turn ended: model_error "529 overloaded: the service is busy"',
          providerId: 'prov-1',
          provider: 'OpenCode',
          model: 'GLM-5',
        },
        runId: 'run-1',
        onRetry: () => {},
        onDismiss: () => {},
      }),
    );
    const swapIdx = html.indexOf('换 Coordinator 模型');
    const retryIdx = html.indexOf('data-testid="chief-turn-retry"');
    const traceIdx = html.indexOf('data-testid="run-trace-link"');
    expect(traceIdx).toBeGreaterThan(-1);
    expect(swapIdx).toBeGreaterThan(traceIdx);
    expect(retryIdx).toBeGreaterThan(swapIdx);
    expect(html).toContain('sm:min-w-22');
  });

  test('QuickReplies uses dark:border-border, whitespace-nowrap, and index+text keys', () => {
    const html = renderWithApp(
      createElement(QuickReplies, {
        replies: ['继续', '先看计划'],
        hidden: false,
        onSend: () => {},
        onPreview: () => {},
      }),
    );
    expect(html).toContain('dark:border-border');
    expect(html).toContain('whitespace-nowrap');
    expect(html).not.toContain('whitespace-normal');
    expect(readSrc('chief/quick-replies.tsx')).toContain('key={`${index}:${text}`}');
  });

  test('MessageMeta drops transition-opacity, MessagePressMenu preserves touch selection, and ChiefConversation keeps connection banner & AA earlier rows', () => {
    const metaSrc = readSrc('components/chat/message-meta.tsx');
    expect(metaSrc).not.toContain('transition-opacity');
    expect(metaSrc).toContain('max-w-36 min-w-0 truncate');
    expect(metaSrc).toContain('<Undo aria-hidden className="size-4" />');

    const pressMenuSrc = readSrc('components/chat/message-press-menu.tsx');
    expect(pressMenuSrc).not.toContain('pointer-coarse:select-none');

    const convSrc = readSrc('chief/chief-conversation.tsx');
    expect(convSrc).not.toContain('data-testid="chief-earlier" className="opacity-60"');
    expect(convSrc).not.toContain(
      "!hideComposer && (outage.phase === 'reconnecting' || outage.phase === 'long-outage')",
    );
  });
});
