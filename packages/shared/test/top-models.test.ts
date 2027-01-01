import { describe, expect, it } from 'vitest';
import {
  patchTopModelsSettingsBodySchema,
  putTopModelsBodySchema,
  roleNoteSourceSchema,
  topModelSchema,
  topModelsOrganizeJobSummarySchema,
  topModelsSchema,
} from '../src/models/top-models.js';
import { ROLE_NOTE_MAX, ROLE_TAGS_MAX } from '../src/protocol/common.js';

describe('top-models', () => {
  it('validates topModelSchema non-blank provider/modelId, trimming, and roleNote/tags bounds', () => {
    expect(
      topModelSchema.parse({
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        thinkingLevel: 'medium',
        roleNote: '  Great for refactors  ',
        roleNoteSource: 'manual',
        tags: ['coding', 'fast'],
      }),
    ).toEqual({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      thinkingLevel: 'medium',
      roleNote: 'Great for refactors',
      roleNoteSource: 'manual',
      tags: ['coding', 'fast'],
    });

    expect(
      topModelSchema.parse({
        provider: 'openai',
        modelId: 'gpt-5',
        thinkingLevel: null,
        roleNote: null,
      }),
    ).toMatchObject({ provider: 'openai', thinkingLevel: null, roleNote: null });

    expect(roleNoteSourceSchema.parse('auto')).toBe('auto');
    expect(roleNoteSourceSchema.safeParse('system').success).toBe(false);

    const tooManyTags = Array.from({ length: ROLE_TAGS_MAX + 1 }, (_, i) => `tag-${i}`);
    for (const invalid of [
      { provider: '   ', modelId: 'gpt-5', thinkingLevel: null },
      { provider: 'openai', modelId: '', thinkingLevel: null },
      { provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'bogus' },
      {
        provider: 'openai',
        modelId: 'gpt-5',
        thinkingLevel: null,
        roleNote: 'n'.repeat(ROLE_NOTE_MAX + 1),
      },
      { provider: 'openai', modelId: 'gpt-5', thinkingLevel: null, tags: tooManyTags },
    ]) {
      expect(topModelSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('rejects duplicate (provider, modelId) pairs in topModelsSchema with index path and allows same modelId across providers', () => {
    expect(
      topModelsSchema.parse([
        { provider: 'anthropic', modelId: 'shared-id', thinkingLevel: null },
        { provider: 'openrouter', modelId: 'shared-id', thinkingLevel: null },
      ]),
    ).toHaveLength(2);

    const dup = topModelsSchema.safeParse([
      { provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
      { provider: 'openai', modelId: 'gpt-5', thinkingLevel: null },
      { provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevel: 'high' },
    ]);
    expect(dup.success).toBe(false);
    if (!dup.success) {
      expect(dup.error.issues[0]?.path).toEqual([2]);
      expect(dup.error.issues[0]?.message).toBe('duplicate model');
    }
  });

  it('validates organize job summaries, strict settings patch, and putTopModelsBodySchema', () => {
    expect(
      topModelsOrganizeJobSummarySchema.parse({
        jobId: 'job-1',
        status: 'completed',
        trigger: 'periodic',
        startedAt: 1_700_000_000_000,
        finishedAt: 1_700_000_005_000,
        count: 3,
        models: [{ provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevel: null }],
        updatedAt: null,
        unverifiedCount: 0,
        cacheHits: 2,
        webLookups: 1,
        skippedUnchanged: false,
      }),
    ).toMatchObject({ jobId: 'job-1', status: 'completed', trigger: 'periodic' });

    for (const invalidJob of [
      { jobId: '', status: 'running', trigger: 'manual', startedAt: 0 },
      { jobId: 'j'.repeat(129), status: 'running', trigger: 'manual', startedAt: 0 },
      { jobId: 'j1', status: 'cancelled', trigger: 'manual', startedAt: 0 },
      { jobId: 'j1', status: 'running', trigger: 'cron', startedAt: 0 },
      { jobId: 'j1', status: 'running', trigger: 'manual', startedAt: -1 },
      { jobId: 'j1', status: 'failed', trigger: 'manual', startedAt: 0, error: 'e'.repeat(1001) },
      { jobId: 'j1', status: 'failed', trigger: 'manual', startedAt: 0, code: 'c'.repeat(129) },
    ]) {
      expect(topModelsOrganizeJobSummarySchema.safeParse(invalidJob).success).toBe(false);
    }

    expect(patchTopModelsSettingsBodySchema.parse({ autoOrganize: true })).toEqual({
      autoOrganize: true,
    });
    expect(
      patchTopModelsSettingsBodySchema.safeParse({ autoOrganize: true, extra: 1 }).success,
    ).toBe(false);

    expect(
      putTopModelsBodySchema.parse({
        models: [{ provider: 'openai', modelId: 'gpt-5', thinkingLevel: null }],
        updatedAt: null,
      }),
    ).toMatchObject({ updatedAt: null });
  });
});
