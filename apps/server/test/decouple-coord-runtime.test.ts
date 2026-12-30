import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  builtinModelIds,
  catalogContextWindow,
  catalogModelCost,
  DEFAULT_CONTEXT_WINDOW,
  isBuiltinProvider,
} from '../src/accounts/providers/provider-catalog.js';
import { probeProvider } from '../src/accounts/providers/provider-probe.js';
import {
  compactionSummaryText,
  runDirectOneShot,
} from '../src/services/coordinator/coordinator-oneshot.js';
import {
  fairSectionBudgets,
  HANDOFF_SECTION_BUDGETS,
  historyExcerpt,
} from '../src/services/coordinator/handoff-text.js';

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const COORD_RUNTIME_RE = new RegExp(['coordinator', 'runtime'].join('/'));
const PI_DURABLE_RE = new RegExp(['@earendil-works', `pi-${'durable'}`].join('/'));

/** Files Wave 30 must keep decoupled from legacy coordinator runtime and durable store. */
const decoupledFiles = [
  'src/services/oar/oar-session-handoff.ts',
  'src/accounts/providers/providers.ts',
  'src/accounts/providers/token-usage-cost.ts',
  'src/accounts/providers/routing-rules.ts',
  'src/state/projects/source-tiers.ts',
  'src/accounts/providers/provider-test.ts',
  'src/accounts/providers/provider-catalog.ts',
  'src/services/coordinator/handoff-text.ts',
  'src/services/coordinator/coordinator-oneshot.ts',
  'src/accounts/providers/provider-probe.ts',
  'build.mjs',
];

describe('Wave 27-C: services are decoupled from legacy runtime', () => {
  test('no in-scope file imports legacy runtime or durable store packages', () => {
    for (const relative of decoupledFiles) {
      const source = readFileSync(join(serverRoot, relative), 'utf8');
      expect(source, `${relative} still imports legacy runtime`).not.toMatch(COORD_RUNTIME_RE);
      expect(source, `${relative} still imports durable store`).not.toMatch(PI_DURABLE_RE);
    }
  });
});

describe('neutral handoff text helpers', () => {
  test('fair budgets honor each minimum and never exceed a section ceiling', () => {
    const budgets = fairSectionBudgets(HANDOFF_SECTION_BUDGETS, 20_000);
    expect(budgets).toHaveLength(HANDOFF_SECTION_BUDGETS.length);
    budgets.forEach((budget, i) => {
      expect(budget).toBeGreaterThanOrEqual(HANDOFF_SECTION_BUDGETS[i]?.min ?? 0);
      expect(budget).toBeLessThanOrEqual(HANDOFF_SECTION_BUDGETS[i]?.max ?? 0);
    });
    expect(budgets[0]).toBe(HANDOFF_SECTION_BUDGETS[0].max);
  });

  test('historyExcerpt keeps both ends and names the pointer', () => {
    const excerpt = historyExcerpt('A'.repeat(500), 80, 'read_history');
    expect(excerpt).toContain('A');
    expect(excerpt).toContain('read_history');
    expect(excerpt.length).toBeLessThanOrEqual(80);
  });
});

describe('neutral direct one-shot summarizer', () => {
  function fakeModels() {
    const seen: Record<string, unknown>[] = [];
    const models = {
      getModel: (provider: string, modelId: string) => ({ provider, id: modelId }),
      completeSimple: async (
        _model: unknown,
        _context: unknown,
        options: Record<string, unknown>,
      ) => {
        seen.push(options);
        return { stopReason: 'stop', content: [{ type: 'text', text: 'brief' }] };
      },
    };
    return { models, seen };
  }

  test('uses low reasoning by default, honors an explicit level and omits off', async () => {
    const { models, seen } = fakeModels();
    const ref = { provider: 'p', modelId: 'm' };
    expect(
      (
        await runDirectOneShot(models as never, ref, {
          prompt: 'x',
          stage: 'oar-handoff',
          validateCompactionSummary: true,
        })
      ).text,
    ).toBe('brief');
    await runDirectOneShot(
      models as never,
      { ...ref, thinkingLevel: 'high' },
      { prompt: 'y', stage: 'oar-handoff', validateCompactionSummary: true },
    );
    await runDirectOneShot(
      models as never,
      { ...ref, thinkingLevel: 'off' },
      { prompt: 'z', stage: 'oar-handoff', validateCompactionSummary: true },
    );
    expect(seen[0]).toMatchObject({ reasoning: 'low' });
    expect(seen[1]).toMatchObject({ reasoning: 'high' });
    expect(seen[2]?.reasoning).toBeUndefined();
  });

  test('fails fast when the configured model is unavailable', async () => {
    const { models } = fakeModels();
    await expect(
      runDirectOneShot(
        { ...models, getModel: () => undefined } as never,
        { provider: 'p', modelId: 'missing' },
        { prompt: 'x', stage: 'oar-handoff' },
      ),
    ).rejects.toThrow(/not available/);
  });

  test('rejects a memory-pass answer instead of returning it as a brief', () => {
    expect(() => compactionSummaryText('{"edits":[],"used":3}')).toThrow(/memory-pass/);
    expect(compactionSummaryText('```md\nbrief\n```')).toBe('brief');
  });
});

describe('neutral provider catalog', () => {
  test('resolves builtin catalog facts from the pi-ai SDK', () => {
    expect(isBuiltinProvider('anthropic')).toBe(true);
    expect(isBuiltinProvider('not-a-provider')).toBe(false);
    const ids = [...builtinModelIds('anthropic')];
    expect(ids.length).toBeGreaterThan(0);
    expect(catalogModelCost('anthropic', ids[0] ?? '')).toBeDefined();
    expect(catalogContextWindow('anthropic', ids[0] ?? '')).toBeGreaterThan(0);
  });

  test('unknown providers fall back to the default context window', () => {
    expect(catalogContextWindow('not-a-provider', 'any')).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(builtinModelIds('not-a-provider').size).toBe(0);
  });
});

describe('neutral provider probe', () => {
  test('reports an invalid protocol without making a network request', async () => {
    const fetch = async () => {
      throw new Error('probe must not call fetch');
    };
    await expect(
      probeProvider({
        config: { kind: 'http', providerId: 'p', models: [{ id: 'm', name: 'm' }] },
        apiKey: null,
        model: 'm',
        fetch: fetch as unknown as typeof globalThis.fetch,
        timeoutMs: 1_000,
      }),
    ).resolves.toEqual({
      failure: 'invalid',
      reason: 'The provider protocol or base URL is unavailable.',
    });
  });
});
