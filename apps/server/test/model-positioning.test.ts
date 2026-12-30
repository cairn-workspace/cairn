import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalPositioningModelId,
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
});
