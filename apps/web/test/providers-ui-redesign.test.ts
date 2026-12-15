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
import { routingTargets } from '../src/api/model-routing.js';
import { ModelPicker } from '../src/components/settings/model-picker.js';
import { resolveScenario } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { resolveModelRoutingTab } from '../src/resources/model-routing-page.js';
import { ProvidersSection } from '../src/resources/providers-page.js';
import { RoleRoutingMatrix } from '../src/resources/role-routing-matrix.js';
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

  it('reveals SortableGrip on row hover and aligns aside badges inline on one row', () => {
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
    expect(gripHtml).toContain('opacity-0');
    expect(gripHtml).toContain('group-hover/row:opacity-100');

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

  it('gives ModelPicker and RoleRoutingMatrix room to avoid double-truncating Coordinator labels', () => {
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

    const matrixHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, {
            children: createElement(RoleRoutingMatrix, {
              settings: {
                rules: [
                  {
                    id: 'r-coord',
                    teamId: 'team-1',
                    use: 'coordinator',
                    provider: 'opencode-go-1',
                    modelId: 'iceman-contributor-free',
                    thinkingLevel: null,
                    machineId: null,
                    requiredCapabilities: null,
                    seededFromAgentId: null,
                    createdAt: NOW,
                    updatedAt: NOW,
                  },
                ],
                policies: [],
                sessionDefault: { reason: 'none', provider: null, modelId: null },
                ruleIssues: [],
              },
              targets: routingTargets({
                providers: [
                  {
                    id: 'opencode-go-1',
                    providerId: 'opencode-go-1',
                    label: 'OpenCode Go',
                    kind: 'custom',
                    baseUrl: 'https://models.example.test/v1',
                    api: 'openai-completions',
                    authHeader: true,
                    compat: {},
                    models: [{ id: 'iceman-contributor-free', name: 'Iceman Contributor Free' }],
                    createdBy: 'owner-test',
                    createdAt: NOW,
                    updatedAt: NOW,
                  },
                ],
                routing: undefined,
              }),
              options: [
                {
                  provider: 'opencode-go-1',
                  providerLabel: 'OpenCode Go',
                  runtime: 'openai-compat',
                  modelId: 'iceman-contributor-free',
                  modelName: 'Iceman Contributor Free',
                },
              ],
              onSave: () => undefined,
              fixer: { pendingUse: null, apply: () => undefined },
            }),
          }),
        }),
      }),
    );
    expect(matrixHtml).toContain('data-testid="role-routing-matrix"');
    expect(matrixHtml).toContain('data-testid="role-matrix-row-coordinator"');
    expect(matrixHtml).toContain('data-testid="role-matrix-row-session"');
    expect(matrixHtml).toContain('data-testid="role-matrix-row-review"');
    expect(matrixHtml).toContain('Iceman Contributor Free');
    expect(matrixHtml).toContain('openai-compat');

    const unavailableHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, {
            children: createElement(RoleRoutingMatrix, {
              settings: {
                rules: [
                  {
                    id: 'r-coord',
                    teamId: 'team-1',
                    use: 'coordinator',
                    provider: 'missing-provider',
                    modelId: 'missing-model',
                    thinkingLevel: null,
                    machineId: null,
                    requiredCapabilities: null,
                    seededFromAgentId: null,
                    createdAt: NOW,
                    updatedAt: NOW,
                  },
                ],
                policies: [],
                sessionDefault: { reason: 'none', provider: null, modelId: null },
                ruleIssues: [],
              },
              targets: [],
              options: [
                {
                  provider: 'opencode-go-1',
                  providerLabel: 'OpenCode Go',
                  runtime: 'openai-compat',
                  modelId: 'iceman-contributor-free',
                  modelName: 'Iceman Contributor Free',
                },
              ],
              onSave: () => undefined,
              fixer: { pendingUse: null, apply: () => undefined },
            }),
          }),
        }),
      }),
    );
    expect(unavailableHtml).toContain('data-testid="role-matrix-alert-coordinator"');
    expect(unavailableHtml).toContain('data-testid="role-matrix-replace-coordinator"');
    expect(unavailableHtml).toContain('bg-(--tint-wait-soft)');
    expect(unavailableHtml).toContain('当前模型不可用');
  });
});
