import type { ClientRect, Collision, UniqueIdentifier } from '@dnd-kit/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type DragCollisionMemory,
  isVisibleProviderStatus,
  PROVIDER_STATUS,
  ProviderInstanceRow,
  SortableGrip,
  stabilizeClosestCollision,
} from '../src/components/providers/provider-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { ModelPicker } from '../src/components/settings/model-picker.js';
import { RoutingGraph } from '../src/components/settings/routing-graph.js';
import { resolveScenario } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { resolveModelRoutingTab } from '../src/resources/model-routing-page.js';
import { ProvidersSection } from '../src/resources/providers-page.js';
import { QuotaSection } from '../src/resources/subscription-quota.js';

vi.mock('../src/fixtures/scenario.js', { spy: true });
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 11, 2, 12);
const t: TFunc = (source, vars) => translate('zh', {}, source, vars);

function renderRow(statusGlyph: keyof typeof PROVIDER_STATUS) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(
        TooltipProvider,
        null,
        createElement(ProviderInstanceRow, {
          item: {
            id: 'test-row',
            name: 'Antigravity 订阅',
            secondary: 'xmon235@gmail.com',
            Mark: () => createElement('svg'),
            statusLabel: PROVIDER_STATUS[statusGlyph].label,
            statusGlyph,
            tone: PROVIDER_STATUS[statusGlyph].tone,
          },
          selected: false,
          onSelect: () => undefined,
        }),
      ),
    }),
  );
}

describe('providers UI redesign invariants', () => {
  it('hides status marks on ok and off rows while keeping actionable marks visible', () => {
    expect(isVisibleProviderStatus('ok')).toBe(false);
    expect(isVisibleProviderStatus('off')).toBe(false);
    for (const glyph of ['warn', 'fail', 'cooling', 'exhausted', 'expired'] as const) {
      expect(isVisibleProviderStatus(glyph)).toBe(true);
      expect(renderRow(glyph)).toContain('data-testid="provider-status-mark"');
    }
    expect(renderRow('ok')).not.toContain('data-testid="provider-status-mark"');
    expect(renderRow('off')).not.toContain('data-testid="provider-status-mark"');
    expect(renderRow('ok')).toContain('xmon235@gmail.com');
  });

  it('holds the collision target through small boundary crossings before switching rows', () => {
    const rowRect = (top: number): ClientRect => ({
      width: 100,
      height: 100,
      top,
      left: 0,
      right: 100,
      bottom: top + 100,
    });
    const activeRect = (centerY: number): ClientRect => ({
      width: 10,
      height: 20,
      top: centerY - 10,
      left: 0,
      right: 10,
      bottom: centerY + 10,
    });
    const droppableRects = new Map<UniqueIdentifier, ClientRect>([
      ['first', rowRect(0)],
      ['second', rowRect(100)],
    ]);
    const memory: DragCollisionMemory = { activeId: 'active', overId: 'first' };
    const targetAt = (centerY: number, collisions: Collision[]) =>
      stabilizeClosestCollision({
        activeId: 'active',
        memory,
        collisions,
        droppableRects,
        collisionRect: activeRect(centerY),
      })[0]?.id;

    expect(targetAt(102, [{ id: 'second' }, { id: 'first' }])).toBe('first');
    expect(memory.overId).toBe('first');
    expect(targetAt(105, [{ id: 'second' }, { id: 'first' }])).toBe('second');
    expect(memory.overId).toBe('second');
    expect(targetAt(99, [{ id: 'first' }, { id: 'second' }])).toBe('second');
    expect(memory.overId).toBe('second');
    expect(targetAt(95, [{ id: 'first' }, { id: 'second' }])).toBe('first');
    expect(memory.overId).toBe('first');
  });

  it('resolves model-routing tabs from search params and routing hash anchors', () => {
    expect(resolveModelRoutingTab(new URLSearchParams(), '')).toBe('providers');
    expect(resolveModelRoutingTab(new URLSearchParams('scenario=model-routing'), '')).toBe(
      'providers',
    );
    expect(resolveModelRoutingTab(new URLSearchParams('tab=routing'), '')).toBe('routing');
    expect(resolveModelRoutingTab(new URLSearchParams(), '#route-coordinator')).toBe('routing');
    expect(resolveModelRoutingTab(new URLSearchParams(), '#frequent-models')).toBe('routing');
  });

  it('omits redundant type-and-model-count subtitle from provider rows while keeping secondary account label', () => {
    vi.mocked(resolveScenario).mockReturnValue({
      todos: [],
      now: NOW,
      resources: {
        skills: [],
        mcpServers: [],
        machines: [],
        providers: [
          {
            id: 'p-custom',
            providerId: 'anthropic',
            label: 'anthropic-ultra',
            kind: 'custom',
            baseUrl: 'https://models.example.test/v1',
            api: 'anthropic-messages',
            authHeader: true,
            compat: {},
            models: [
              { id: 'm1', name: 'M1' },
              { id: 'm2', name: 'M2' },
              { id: 'm3', name: 'M3' },
            ],
            configurationFingerprint: 'a'.repeat(32),
            createdBy: 'owner-test',
            createdAt: NOW,
            updatedAt: NOW,
          },
          {
            id: 'p-codex',
            providerId: 'openai-codex',
            label: 'ChatGPT',
            accountName: 'xmon235@gmail.com',
            kind: 'custom',
            baseUrl: 'https://chatgpt.com/backend-api/codex',
            api: 'openai-responses',
            authHeader: false,
            compat: {},
            models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
            createdBy: 'owner-test',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        providerSources: [],
        accounts: { routing: { connections: [] } },
      },
    });
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: new QueryClient(),
          children: createElement(MemoryRouter, {
            children: createElement(TooltipProvider, null, createElement(ProvidersSection)),
          }),
        }),
      }),
    );
    const listHtml = html.slice(0, html.indexOf('data-testid="routing-add-provider"'));
    expect(listHtml).not.toContain('data-testid="provider-subtitle"');
    expect(listHtml).not.toMatch(/(订阅|OAuth|自定义端点|API key) · \d+ 个模型/);
    expect(listHtml).toContain('xmon235@gmail.com');
  });

  it('keeps SortableGrip visible at rest and aligns aside badges inline on one row', () => {
    const gripHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(
          TooltipProvider,
          null,
          createElement(SortableGrip, { dragging: false, testId: 'provider-drag-grip' }),
        ),
      }),
    );
    expect(gripHtml).toContain('data-testid="provider-drag-grip"');
    expect(gripHtml).not.toContain('opacity-0');

    const rowHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(
          TooltipProvider,
          null,
          createElement(ProviderInstanceRow, {
            item: {
              id: 'claude-exhausted',
              name: 'Claude 订阅',
              Mark: () => createElement('svg'),
              statusLabel: '额度用尽',
              statusGlyph: 'exhausted',
              tone: 'off',
              aside: createElement('span', { 'data-testid': 'aside-badge' }, '剩 0%'),
            },
            selected: false,
            onSelect: () => undefined,
          }),
        ),
      }),
    );
    expect(rowHtml).toContain('flex-row items-center');
    expect(rowHtml).not.toContain('flex-col items-end');
  });

  it('shows QuotaSection readings without Cairn 记录 / 近 24 小时', () => {
    const withWindow = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QuotaSection, {
          id: 'claude-1',
          kind: 'claude',
          now: NOW,
          windows: [{ name: 'five_hour', utilization: 0.4, resetsAt: NOW + 3_600_000, observedAt: NOW }],
        }),
      }),
    );
    expect(withWindow).toContain('订阅额度');
    expect(withWindow).not.toContain('Cairn 记录');
    expect(withWindow).not.toContain('近 24 小时');
  });

  it('centers vendor icon with two-line provider text instead of top-aligning with mt-0.5', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(
          TooltipProvider,
          null,
          createElement(ProviderInstanceRow, {
            item: {
              id: 'antigravity-1',
              name: 'Antigravity 订阅',
              secondary: 'xmon235@gmail.com',
              statusGlyph: 'ok',
              statusLabel: '',
              tone: 'ok',
              Mark: ({ className }) => createElement('svg', { 'data-testid': 'vendor-mark', className }),
            },
            selected: false,
            onSelect: () => undefined,
          }),
        ),
      }),
    );
    expect(html).toContain('flex min-w-0 flex-1 items-center gap-2 p-px');
    expect(html).not.toContain('items-start gap-2 p-px');
    expect(html).not.toContain('mt-0.5 size-4 flex-none');
  });

  it('gives ModelPicker and RoutingGraph room to avoid double-truncating Coordinator labels', () => {
    const pickerHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(ModelPicker, {
          use: 'coordinator',
          rule: { provider: 'opencode-go-1', modelId: 'iceman-contributor-free' },
          options: [
            {
              provider: 'opencode-go-1',
              providerLabel: 'OpenCode Go',
              runtime: 'openai-compat',
              modelId: 'iceman-contributor-free',
              modelName: 'Iceman Contributor Free',
              coordinatorThinkingLevels: ['off', 'medium'],
              coordinatorThinkingDefault: 'medium',
            },
          ],
          onPick: () => undefined,
        }),
      }),
    );
    expect(pickerHtml).toContain('max-w-104');
    expect(pickerHtml).toContain('min-w-0 truncate text-ui text-content-secondary');
    expect(pickerHtml).not.toContain('flex-none truncate');

    const graphHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(
          TooltipProvider,
          null,
          createElement(RoutingGraph, {
            groups: [
              {
                label: 'Coordinator 与任务',
                nodes: [
                  {
                    id: 'coordinator',
                    name: 'Coordinator',
                    tag: 'Iceman Contributor Free',
                    target: 'provider:opencode-go-1',
                  },
                ],
              },
            ],
            targets: [
              {
                id: 'provider:opencode-go-1',
                name: 'OpenCode Go',
              },
            ],
          }),
        ),
      }),
    );
    expect(graphHtml).toContain('grid-cols-[minmax(0,19rem)_minmax(1.5rem,1fr)_minmax(0,16rem)]');
    expect(graphHtml).toContain(
      'min-w-0 max-w-44 shrink-0 truncate max-sm:max-w-none max-sm:shrink',
    );
    expect(graphHtml).toContain('overflow-hidden rounded-(--radius-control) bg-group');
    expect(graphHtml).not.toMatch(/\bborder-border\b|data-slot="separator"/);

    const longProjectHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(
          TooltipProvider,
          null,
          createElement(RoutingGraph, {
            groups: [
              {
                label: '项目单独设置',
                nodes: [
                  {
                    id: 'project:p1:coordinator',
                    name: 'Extremely Long Workspace Project Name · Coordinator',
                    tag: 'Claude Opus 5.5',
                    target: 'provider:claude-1',
                    broken: true,
                  },
                ],
              },
            ],
            targets: [
              {
                id: 'provider:claude-1',
                name: 'Claude',
              },
            ],
          }),
        ),
      }),
    );
    expect(longProjectHtml).toContain('max-w-44 shrink-0 truncate');
    expect(longProjectHtml).toContain('不可用');
  });
});
