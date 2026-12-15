import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PhoneTabs } from '../src/board/phone-tabs.js';
import { ContextMeterRing } from '../src/chief/context-meter-ring.js';
import { MessageBubble } from '../src/components/chat/message-bubble.js';
import { ProviderPanel } from '../src/components/providers/provider-panel.js';
import { TaskRow } from '../src/components/thread/task-row.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EmbeddedShell } from '../src/pages/shell.js';
import { MachineRowView } from '../src/resources/machine-row.js';
import { SkillDetailView } from '../src/resources/skill-detail-view.js';

const SRC = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');

function renderWithShell(node: ReturnType<typeof createElement>) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, null, node),
        }),
      }),
    }),
  );
}

describe('#53 UI redesign regressions (A1-A5, D1-D4)', () => {
  it('A1: renders phone-tabs on scale without capsule-blob or floating shadows and wires drawer initialFocus + tooltip suppression', () => {
    const html = renderWithShell(
      createElement(PhoneTabs, { pane: null, badge: 1, onSection: () => undefined }),
    );
    expect(html).toContain('data-slot="phone-tabs"');
    expect(html).toContain('rounded-(--radius-window)');
    expect(html).toContain('rounded-(--radius-card)');
    expect(html).toContain('shadow-(--e1)');
    expect(html).not.toContain('rounded-full p-1');
    expect(html).not.toContain('shadow-(--e3)');

    const appSidebar = readSrc('board/app-sidebar.tsx');
    expect(appSidebar).toContain('initialFocus={drawerRef}');
    expect(appSidebar).toContain('inDrawer');
    const sidebar = readSrc('board/sidebar.tsx');
    expect(sidebar).toContain('SidebarTooltipsDisabledContext');
  });

  it('A2 & D3: renders compact 44px provider rail, elevated right card, narrow drill-down back button, and vertical full-width baseUrl form', () => {
    const html = renderWithShell(
      createElement(ProviderPanel, {
        items: [
          {
            id: 'relay-r3',
            name: 'R3 网关',
            statusGlyph: 'ok',
            statusLabel: '',
            tone: 'ok',
            Mark: () => createElement('svg'),
          },
        ],
        selectedId: 'relay-r3',
        onSelect: () => undefined,
        narrowDetailOpen: true,
        onNarrowBack: () => undefined,
        children: createElement('div', { 'data-testid': 'detail-child' }, 'detail'),
      }),
    );
    expect(html).toContain('grid-cols-[16.5rem_minmax(0,1fr)]');
    expect(html).toContain('min-h-11');
    expect(html).toContain('bg-card p-5 shadow-(--e1)');

    const panelSrc = readSrc('components/providers/provider-panel.tsx');
    expect(panelSrc).toContain('testId="provider-back-list"');
    expect(panelSrc).toContain('返回服务商列表');
    expect(panelSrc).toContain('narrowDetailOpen ?? localDetailOpen');

    const editors = readSrc('resources/provider-editors.tsx');
    expect(editors).toContain('data-testid="provider-connection"');
    expect(editors).toMatch(/provider-connection"[\s\S]{0,60}flex flex-col gap-3/);
    const providersPage = readSrc('resources/providers-page.tsx');
    expect(providersPage).toContain('data-testid="providers-no-runner-banner"');
    expect(providersPage).toContain('订阅需要先接入执行机');
  });

  it('A3: renders decoupled TaskRow semantic icons with hover/selection checkboxes, circular runner dots, and readable MachineRow dots', () => {
    const restHtml = renderWithShell(
      createElement(TaskRow, {
        title: 'Investigate flaky build',
        glyph: 'failed',
        word: '失败',
        what: '退出码 1',
        where: null,
        age: '2m',
        waiting: false,
        check: { label: 'select', onCheck: () => undefined, checked: false },
      }),
    );
    expect(restHtml).toContain('data-slot="task-status-icon"');
    expect(restHtml).toContain('data-status-icon="failed"');
    expect(restHtml).toContain('opacity-0 group-hover/task:opacity-100');

    const selectedHtml = renderWithShell(
      createElement(TaskRow, {
        title: 'Investigate flaky build',
        glyph: 'ring',
        word: '进行中',
        what: '测试中',
        where: null,
        age: '1m',
        waiting: false,
        selectionActive: true,
        check: { label: 'select', onCheck: () => undefined, checked: false },
      }),
    );
    expect(selectedHtml).toContain('data-status-icon="running"');
    expect(selectedHtml).toContain('opacity-100');

    const machineHtml = renderWithShell(
      createElement(MachineRowView, {
        machine: { id: 'm1', name: 'Studio', hostname: 'studio.local', online: true },
        machines: [],
        isDefault: true,
      }),
    );
    expect(machineHtml).toContain('class="text-content-secondary">·<');
    expect(machineHtml).not.toContain('text-content-faint">·');

    const runnerPanel = readSrc('board/machines-panel.tsx');
    expect(runnerPanel).toContain('data-testid="runner-mark"');
    expect(runnerPanel).not.toContain('data-mark');
  });

  it('A4: omits duplicate back button inside desktop EmbeddedShell and keeps delete inside overflow menu with structured empty guide', () => {
    const embeddedHtml = renderWithShell(
      createElement(EmbeddedShell.Provider, {
        value: { titleMetaSlot: null, setBreadcrumbTail: () => undefined },
        children: createElement(SkillDetailView, {
          skillId: 'repo-audit',
          skill: { name: 'repo-audit', description: 'Check repo conventions' },
          onBack: () => undefined,
          onRenamed: () => undefined,
          onRequestDelete: () => undefined,
        }),
      }),
    );
    expect(embeddedHtml).not.toContain('data-testid="skill-detail-back"');

    const skillSrc = readSrc('resources/skill-detail-view.tsx');
    expect(skillSrc).toContain('data-testid="skill-detail-more"');
    expect(skillSrc).toContain('data-testid="skill-detail-delete"');
    expect(skillSrc).toContain('data-testid="skill-empty-body"');
    expect(skillSrc).toContain('setBreadcrumbTail === undefined || narrowSettings');
  });

  it('D1: leaves coordinator replies unboxed while retaining owner bubble skin and desktop composer pill with percent', () => {
    const coordHtml = renderWithShell(
      createElement(MessageBubble, { side: 'coordinator' }, 'Plain on-paper response'),
    );
    expect(coordHtml).toContain('bg-transparent');
    expect(coordHtml).not.toContain('bg-(--bubble-fill)');

    const ownerHtml = renderWithShell(
      createElement(MessageBubble, { side: 'owner' }, 'User prompt bubble'),
    );
    expect(ownerHtml).toContain('bg-(--bubble-fill)');

    const meterHtml = renderWithShell(
      createElement(ContextMeterRing, {
        context: { tokens: 24_000, contextWindow: 100_000 },
        showPercent: true,
      }),
    );
    expect(meterHtml).toContain('24%');

    const composerSurface = readSrc('chief/composer-surface.tsx');
    expect(composerSurface).toContain('data-testid="composer-status-pill"');
    expect(composerSurface).toContain('showPercent');
  });
});
