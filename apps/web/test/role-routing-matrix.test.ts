import type { ProviderRecord, RoutingRuleRecord, TeamRoutingSettings } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  buildRoleMatrixRows,
  ROLE_MATRIX_USES,
  routingTargets,
  suggestAvailableModel,
} from '../src/api/model-routing.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { ModelOption } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { FrequentModelsCard } from '../src/resources/frequent-models-card.js';
import { RoleRoutingMatrix } from '../src/resources/role-routing-matrix.js';

const NOW = Date.UTC(2026, 11, 12, 12);

const PROVIDERS: ProviderRecord[] = [
  {
    id: 'p-r3',
    providerId: 'relay-r3',
    label: 'R3 网关',
    kind: 'custom',
    baseUrl: 'https://relay.example.test/v1',
    api: 'anthropic-messages',
    authHeader: true,
    compat: {},
    models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    createdBy: 'owner-test',
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'p-og',
    providerId: 'opencode-go-1',
    label: 'OpenCode Go',
    kind: 'custom',
    baseUrl: 'https://go.example.test/v1',
    api: 'openai-completions',
    authHeader: true,
    compat: {},
    models: [{ id: 'glm-5', name: 'GLM-5' }],
    createdBy: 'owner-test',
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const OPTIONS: ModelOption[] = [
  {
    runtime: 'pi',
    provider: 'relay-r3',
    providerLabel: 'R3 网关',
    modelId: 'claude-sonnet-4-6',
    modelName: 'Claude Sonnet 4.6',
    thinkingLevels: ['off', 'medium', 'high'],
    thinkingDefault: 'medium',
  },
  {
    runtime: 'pi',
    provider: 'opencode-go-1',
    providerLabel: 'OpenCode Go',
    modelId: 'glm-5',
    modelName: 'GLM-5',
    liveness: 'dead',
  },
];

function makeRule(
  use: 'coordinator' | 'session' | 'review',
  provider: string,
  modelId: string,
): RoutingRuleRecord {
  return {
    id: `rule-${use}`,
    teamId: 'team-1',
    use,
    provider,
    modelId,
    thinkingLevel: null,
    machineId: null,
    requiredCapabilities: null,
    seededFromAgentId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('D4 role routing matrix and frequent model cleanup', () => {
  it('buildRoleMatrixRows covers coordinator, session, review and flags unavailable models with usable replacements', () => {
    expect(ROLE_MATRIX_USES).toEqual(['coordinator', 'session', 'review']);
    expect(suggestAvailableModel(OPTIONS)?.modelId).toBe('claude-sonnet-4-6');
    expect(
      suggestAvailableModel(OPTIONS, { provider: 'relay-r3', modelId: 'claude-sonnet-4-6' }),
    ).toBeNull();

    const settings: TeamRoutingSettings = {
      rules: [
        makeRule('coordinator', 'relay-r3', 'claude-sonnet-4-6'),
        makeRule('session', 'opencode-go-1', 'glm-5'),
      ],
      policies: [],
      sessionDefault: { reason: 'coordinator', provider: 'relay-r3', modelId: 'claude-sonnet-4-6' },
      ruleIssues: [],
    };
    const rows = buildRoleMatrixRows({
      settings,
      targets: routingTargets({ providers: PROVIDERS, routing: undefined }),
      options: OPTIONS,
    });

    expect(rows.map((r) => r.use)).toEqual(['coordinator', 'session', 'review']);
    expect(rows[0]?.unavailable).toBe(false);
    expect(rows[1]?.unavailable).toBe(true);
    expect(rows[1]?.suggestedReplacement?.modelId).toBe('claude-sonnet-4-6');
    expect(rows[2]?.unavailable).toBe(false);
    expect(rows[2]?.rule).toBeNull();
  });

  it('renders amber alert row and one-click replace button in RoleRoutingMatrix for unavailable rules', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, {
            children: createElement(RoleRoutingMatrix, {
              settings: {
                rules: [
                  makeRule('coordinator', 'relay-r3', 'claude-sonnet-4-6'),
                  makeRule('session', 'opencode-go-1', 'glm-5'),
                ],
                policies: [],
                sessionDefault: { reason: 'none', provider: null, modelId: null },
                ruleIssues: [],
              },
              targets: routingTargets({ providers: PROVIDERS, routing: undefined }),
              options: OPTIONS,
              onSave: () => undefined,
              fixer: { pendingUse: null, apply: () => undefined },
            }),
          }),
        }),
      }),
    );

    expect(html).toContain('data-testid="role-routing-matrix"');
    expect(html).toContain('role-matrix-row-coordinator');
    expect(html).toContain('role-matrix-row-session');
    expect(html).toContain('role-matrix-row-review');
    expect(html).toContain('data-testid="role-matrix-alert-session"');
    expect(html).toContain('data-testid="role-matrix-replace-session"');
    expect(html).toContain('一键替换为可用模型');
    expect(html).toContain('bg-(--tint-wait-soft)');
  });

  it('resolves FrequentModelsCard subtitles to real provider labels without leaking raw pi and offers replacement', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(TooltipProvider, {
          children: createElement(FrequentModelsCard, {
            models: [
              { provider: 'pi', modelId: 'claude-sonnet-4-6', thinkingLevel: 'high' },
              { provider: 'opencode-go-1', modelId: 'glm-5', thinkingLevel: null },
            ],
            options: OPTIONS,
            providers: [{ providerId: 'relay-r3', label: 'R3 网关' }],
            onChange: () => undefined,
          }),
        }),
      }),
    );

    expect(html).toContain('R3 网关');
    expect(html).toContain('frequent-model-replace');
    expect(html).toContain('row-start-2');
    expect(html).not.toMatch(/>pi</);
  });
});
