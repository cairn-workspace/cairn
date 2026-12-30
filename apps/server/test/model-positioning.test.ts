import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalPositioningModelId,
  computeOrganizeInputFingerprint,
  type ModelPositioningFact,
  positioningModelKey,
  promoteCurrentGenPrimary,
  resolveCandidatePositioningFacts,
} from '../src/accounts/providers/model-positioning.js';
import { mapHarnessSourceModels } from '../src/accounts/providers/provider-harness-sources.js';
import { modelFactCache } from '../src/db/schema.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

describe('3-tier model positioning truth', () => {
  it('Layer 1: preserves runtime default and description through mapHarnessSourceModels into positioning facts', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const mapped = mapHarnessSourceModels(
      [
        {
          id: 'custom-runtime-flagship',
          name: 'Custom Flagship',
          default: true,
          description: 'Vendor default general-purpose reasoning model',
          thinkingLevels: ['low', 'medium', 'high'],
        },
      ],
      'codex',
      s.team.id,
    );
    expect(mapped[0]?.default).toBe(true);
    expect(mapped[0]?.description).toBe('Vendor default general-purpose reasoning model');

    const res = await resolveCandidatePositioningFacts(
      { db: s.db },
      s.team.id,
      [
        {
          provider: 'codex',
          modelId: mapped[0]!.id,
          label: mapped[0]!.name,
          providerLabel: 'Codex',
          quotaHealth: 'healthy',
          vendorDefault: mapped[0]!.default,
          runtimeDescription: mapped[0]!.description,
          thinkingLevels: mapped[0]!.thinkingLevels,
        },
      ],
      Date.now(),
    );
    const fact = res.facts.get(positioningModelKey('codex', 'custom-runtime-flagship'));
    expect(fact).toMatchObject({
      source: 'runtime',
      verified: true,
      vendorDefault: true,
      runtimeDescription: 'Vendor default general-purpose reasoning model',
    });
    expect(res.webLookups).toBe(0);
    expect(res.unverifiedCount).toBe(0);
  });

  it('Layer 2: reads pi-ai catalog metadata and marks older major generations across subfamilies', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const res = await resolveCandidatePositioningFacts(
      { db: s.db },
      s.team.id,
      [
        {
          provider: 'openai',
          modelId: 'gpt-4.1',
          label: 'GPT-4.1',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'openai',
          modelId: 'gpt-5.3-codex',
          label: 'GPT-5.3 Codex',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'openai',
          modelId: 'gpt-6.2-sol',
          label: 'GPT-6.2 Sol',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'anthropic',
          modelId: 'claude-opus-4-6',
          label: 'Claude Opus 4.6',
          providerLabel: 'Anthropic',
          quotaHealth: 'healthy',
        },
        {
          provider: 'anthropic',
          modelId: 'claude-opus-5-5',
          label: 'Claude Opus 5.5',
          providerLabel: 'Anthropic',
          quotaHealth: 'healthy',
        },
      ],
      Date.now(),
    );

    const old41 = res.facts.get(positioningModelKey('openai', 'gpt-4.1'));
    const old53 = res.facts.get(positioningModelKey('openai', 'gpt-5.3-codex'));
    const current62 = res.facts.get(positioningModelKey('openai', 'gpt-6.2-sol'));
    expect(old41?.source).toBe('catalog');
    expect(old41?.verified).toBe(true);
    expect(old41?.contextWindow).toBeGreaterThan(0);
    expect(old41?.olderGeneration).toBe(true);
    expect(old41?.newerSiblingId).toBe('gpt-6.2-sol');
    expect(old53?.olderGeneration).toBe(true);
    expect(old53?.newerSiblingId).toBe('gpt-6.2-sol');
    expect(current62?.olderGeneration).toBe(false);

    const opus46 = res.facts.get(positioningModelKey('anthropic', 'claude-opus-4-6'));
    const opus55 = res.facts.get(positioningModelKey('anthropic', 'claude-opus-5-5'));
    expect(opus46?.olderGeneration).toBe(true);
    expect(opus55?.olderGeneration).toBe(false);

    expect(canonicalPositioningModelId('devin', 'swe-2-high')).toBe('swe-2');
    expect(canonicalPositioningModelId('codex', 'swe-2-high')).toBe('swe-2-high');

    const familyRes = await resolveCandidatePositioningFacts(
      { db: s.db },
      s.team.id,
      [
        {
          provider: 'openai',
          modelId: 'gpt-5.3-sol',
          label: 'GPT-5.3 Sol',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'openai',
          modelId: 'gpt-6.1-sol-preview',
          label: 'GPT-6.1 Sol Preview',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'openai',
          modelId: 'gpt-6.2-sol',
          label: 'GPT-6.2 Sol',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'openai',
          modelId: 'gpt-6.3-astra',
          label: 'GPT-6.3 Astra',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
      ],
      Date.now(),
    );
    expect(familyRes.facts.get(positioningModelKey('openai', 'gpt-6.1-sol-preview'))).toMatchObject(
      {
        olderGeneration: true,
        newerSiblingId: 'gpt-6.2-sol',
      },
    );
    expect(familyRes.facts.get(positioningModelKey('openai', 'gpt-5.3-sol'))).toMatchObject({
      olderGeneration: true,
      newerSiblingId: 'gpt-6.2-sol',
    });
  });

  it('Layer 3: caches web lookups in SQLite model_fact_cache and leaves unfound models unverified without guessing', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const webSearch = vi.fn(async (_teamId: string, query: string) => {
      if (query.includes('opaque-brand-x1')) {
        return {
          results: [
            {
              url: 'https://example.com/models/x1',
              title: 'Opaque X1 Overview',
              text: 'Official lightweight multilingual summarization model.',
              fetchedAt: new Date(now).toISOString(),
            },
          ],
        };
      }
      return { results: [] };
    });

    const candidates = [
      {
        provider: 'acp:doubao',
        modelId: 'opaque-brand-x1',
        label: 'Opaque X1',
        providerLabel: '豆包',
        quotaHealth: 'healthy' as const,
      },
      {
        provider: 'acp:doubao',
        modelId: 'mystery-unindexed-z9',
        label: 'Mystery Z9',
        providerLabel: '豆包',
        quotaHealth: 'healthy' as const,
      },
    ];

    const first = await resolveCandidatePositioningFacts(
      { db: s.db, webSearch },
      s.team.id,
      candidates,
      now,
    );
    expect(first.webLookups).toBe(2);
    expect(first.cacheHits).toBe(0);
    expect(first.facts.get(positioningModelKey('acp:doubao', 'opaque-brand-x1'))).toMatchObject({
      source: 'web',
      verified: true,
      webSummary: 'Official lightweight multilingual summarization model.',
      webSourceUrl: 'https://example.com/models/x1',
      fromCache: false,
    });
    expect(
      first.facts.get(positioningModelKey('acp:doubao', 'mystery-unindexed-z9')),
    ).toMatchObject({
      source: 'unknown',
      verified: false,
      webSummary: null,
    });
    expect(first.unverifiedCount).toBe(1);

    const rows = s.db
      .select()
      .from(modelFactCache)
      .where(eq(modelFactCache.provider, 'acp:doubao'))
      .all();
    expect(rows).toHaveLength(2);
    const hitRow = rows.find((r) => r.modelId === 'opaque-brand-x1');
    const missRow = rows.find((r) => r.modelId === 'mystery-unindexed-z9');
    expect(hitRow && hitRow.expiresAt - hitRow.fetchedAt).toBe(7 * 24 * 60 * 60 * 1000);
    expect(missRow && missRow.expiresAt - missRow.fetchedAt).toBe(24 * 60 * 60 * 1000);

    expect(webSearch.mock.calls[0]?.[1].startsWith('豆包 ')).toBe(true);

    // Second run hits SQLite cache with zero web lookups.
    const second = await resolveCandidatePositioningFacts(
      { db: s.db, webSearch },
      s.team.id,
      candidates,
      now + 60_000,
    );
    expect(second.webLookups).toBe(0);
    expect(second.cacheHits).toBe(2);
    expect(webSearch).toHaveBeenCalledTimes(2);
    expect(second.facts.get(positioningModelKey('acp:doubao', 'opaque-brand-x1'))?.fromCache).toBe(
      true,
    );
    expect(
      second.facts.get(positioningModelKey('acp:doubao', 'mystery-unindexed-z9'))?.verified,
    ).toBe(false);
  });

  it('promoteCurrentGenPrimary demotes older-generation or unverified #1 in favor of verified current-gen default', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const resolved = await resolveCandidatePositioningFacts(
      { db: s.db },
      s.team.id,
      [
        {
          provider: 'openai',
          modelId: 'gpt-4.1',
          label: 'GPT-4.1',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
        },
        {
          provider: 'openai',
          modelId: 'gpt-6.2-sol',
          label: 'GPT-6.2 Sol',
          providerLabel: 'OpenAI',
          quotaHealth: 'healthy',
          vendorDefault: true,
        },
        {
          provider: 'acp:doubao',
          modelId: 'mystery-z9',
          label: 'Mystery Z9',
          providerLabel: '豆包',
          quotaHealth: 'healthy',
        },
      ],
      Date.now(),
    );

    const promoted = promoteCurrentGenPrimary(
      [
        { provider: 'openai', modelId: 'gpt-4.1', thinkingLevel: null },
        { provider: 'acp:doubao', modelId: 'mystery-z9', thinkingLevel: null },
        { provider: 'openai', modelId: 'gpt-6.2-sol', thinkingLevel: null },
      ],
      resolved.facts,
      new Map([
        [positioningModelKey('openai', 'gpt-4.1'), 'healthy'],
        [positioningModelKey('openai', 'gpt-6.2-sol'), 'healthy'],
        [positioningModelKey('acp:doubao', 'mystery-z9'), 'healthy'],
      ]),
    );

    expect(promoted[0]?.modelId).toBe('gpt-6.2-sol');
  });

  it('promoteCurrentGenPrimary demotes deprecated or unverified #1, prefers healthy vendorDefault, and falls back across tiers', () => {
    const fact = (
      provider: string,
      modelId: string,
      overrides: Partial<ModelPositioningFact> = {},
    ): [string, ModelPositioningFact] => {
      const key = positioningModelKey(provider, modelId);
      return [
        key,
        {
          provider,
          modelId,
          key,
          source: 'runtime',
          verified: true,
          vendorDefault: false,
          runtimeDescription: null,
          contextWindow: null,
          maxTokens: null,
          reasoning: null,
          input: null,
          cost: null,
          free: false,
          deprecated: false,
          olderGeneration: false,
          newerSiblingId: null,
          webSummary: null,
          webSourceUrl: null,
          fromCache: false,
          ...overrides,
        },
      ];
    };

    const m = (provider: string, modelId: string) => ({
      provider,
      modelId,
      thinkingLevel: null,
    });

    const healthyFirst = promoteCurrentGenPrimary(
      [m('openai', 'gpt-6.2'), m('openai', 'gpt-6.2-default')],
      new Map([
        fact('openai', 'gpt-6.2', { verified: true, vendorDefault: false }),
        fact('openai', 'gpt-6.2-default', { verified: true, vendorDefault: true }),
      ]),
      new Map([
        [positioningModelKey('openai', 'gpt-6.2'), 'healthy'],
        [positioningModelKey('openai', 'gpt-6.2-default'), 'healthy'],
      ]),
    );
    expect(healthyFirst[0]?.modelId).toBe('gpt-6.2');

    const missingFactFirst = promoteCurrentGenPrimary(
      [m('openai', 'unknown-first'), m('openai', 'gpt-6.2-default')],
      new Map([fact('openai', 'gpt-6.2-default', { verified: true, vendorDefault: true })]),
      new Map([[positioningModelKey('openai', 'gpt-6.2-default'), 'healthy']]),
    );
    expect(missingFactFirst[0]?.modelId).toBe('unknown-first');

    const deprecatedDemotedToHealthyDefault = promoteCurrentGenPrimary(
      [
        m('openai', 'old-dep'),
        m('openai', 'unverified-default'),
        m('openai', 'healthy-non-default'),
        m('openai', 'low-default'),
        m('openai', 'healthy-default'),
      ],
      new Map([
        fact('openai', 'old-dep', { deprecated: true, verified: true }),
        fact('openai', 'unverified-default', { verified: false, vendorDefault: true }),
        fact('openai', 'healthy-non-default', { verified: true, vendorDefault: false }),
        fact('openai', 'low-default', { verified: true, vendorDefault: true }),
        fact('openai', 'healthy-default', { verified: true, vendorDefault: true }),
      ]),
      new Map([
        [positioningModelKey('openai', 'old-dep'), 'healthy'],
        [positioningModelKey('openai', 'unverified-default'), 'healthy'],
        [positioningModelKey('openai', 'healthy-non-default'), 'healthy'],
        [positioningModelKey('openai', 'low-default'), 'low'],
        [positioningModelKey('openai', 'healthy-default'), 'healthy'],
      ]),
    );
    expect(deprecatedDemotedToHealthyDefault[0]?.modelId).toBe('healthy-default');

    const unverifiedDemotedToNonDefault = promoteCurrentGenPrimary(
      [m('openai', 'unverified-top'), m('openai', 'low-verified'), m('openai', 'healthy-verified')],
      new Map([
        fact('openai', 'unverified-top', { verified: false }),
        fact('openai', 'low-verified', { verified: true, vendorDefault: false }),
        fact('openai', 'healthy-verified', { verified: true, vendorDefault: false }),
      ]),
      new Map([
        [positioningModelKey('openai', 'unverified-top'), 'healthy'],
        [positioningModelKey('openai', 'low-verified'), 'low'],
        [positioningModelKey('openai', 'healthy-verified'), 'healthy'],
      ]),
    );
    expect(unverifiedDemotedToNonDefault[0]?.modelId).toBe('healthy-verified');

    const relaxedLowQuotaFallback = promoteCurrentGenPrimary(
      [m('openai', 'unverified-top'), m('openai', 'unverified-2'), m('openai', 'low-verified')],
      new Map([
        fact('openai', 'unverified-top', { verified: false }),
        fact('openai', 'unverified-2', { verified: false }),
        fact('openai', 'low-verified', { verified: true, vendorDefault: false }),
      ]),
      new Map([
        [positioningModelKey('openai', 'unverified-top'), 'healthy'],
        [positioningModelKey('openai', 'unverified-2'), 'healthy'],
        [positioningModelKey('openai', 'low-verified'), 'low'],
      ]),
    );
    expect(relaxedLowQuotaFallback[0]?.modelId).toBe('low-verified');

    const noReplacementKeepsOrder = promoteCurrentGenPrimary(
      [m('openai', 'unverified-top'), m('openai', 'unverified-2')],
      new Map([
        fact('openai', 'unverified-top', { verified: false }),
        fact('openai', 'unverified-2', { verified: false }),
      ]),
      new Map([
        [positioningModelKey('openai', 'unverified-top'), 'healthy'],
        [positioningModelKey('openai', 'unverified-2'), 'healthy'],
      ]),
    );
    expect(noReplacementKeepsOrder.map((item) => item.modelId)).toEqual([
      'unverified-top',
      'unverified-2',
    ]);
  });

  it('computeOrganizeInputFingerprint normalizes vendorDefault and free strictly against true', () => {
    const baseCandidate = {
      provider: 'openai',
      modelId: 'gpt-6.2',
      label: 'GPT-6.2',
      providerLabel: 'OpenAI',
      quotaHealth: 'healthy' as const,
    };
    const fp = (overrides: { vendorDefault?: true; free?: true }) =>
      computeOrganizeInputFingerprint({
        candidates: [{ ...baseCandidate, ...overrides }],
        manualNotes: [],
        memoryExcerpt: '',
        projectNames: [],
        locale: 'en-US',
      });

    expect(fp({})).toBe(fp({}));
    expect(fp({ vendorDefault: true })).not.toBe(fp({}));
    expect(fp({ free: true })).not.toBe(fp({}));
  });
});
