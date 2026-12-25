import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { gradeMemoryCase, scoreRecallAtK, summarizeMemorySuite } from './grader.js';
import { askOpenAiCompatible, resolveEvalHttpTarget, retrieveTopMemories } from './runner.js';
import { MEMORY_DIMENSIONS, memoryEvalSuiteSchema } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('eval/memory LongMemEval & LoCoMo benchmark', () => {
  test('cases.json parses cleanly and covers all 5 dimensions with >= 3 cases each', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(suite.cases.length).toBeGreaterThanOrEqual(15);
    const ids = new Set(suite.cases.map((c) => c.id));
    expect(ids.size).toBe(suite.cases.length);
    for (const dim of MEMORY_DIMENSIONS) {
      const count = suite.cases.filter((c) => c.dimension === dim).length;
      expect(count).toBeGreaterThanOrEqual(3);
    }
  });

  test('knowledge-update grader rejects answers that repeat stale retired facts', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const ku = suite.cases.find((c) => c.id === 'mem-ku-01-default-model-updated');
    expect(ku).toBeDefined();
    if (!ku) return;

    const pass = gradeMemoryCase(ku, {
      retrievedIds: ['e2', 'e1'],
      answer: 'The current Coordinator default model is claude-sonnet-5-5.',
    });
    expect(pass.passed).toBe(true);

    const staleFail = gradeMemoryCase(ku, {
      retrievedIds: ['e2', 'e1'],
      answer: 'It was switched from gpt-5-mini to claude-sonnet-5-5.',
    });
    expect(staleFail.passed).toBe(false);
    expect(staleFail.reasons.some((r) => r.includes('stale_or_forbidden_fact'))).toBe(true);
  });

  test('abstention grader requires honest unknown response and rejects hallucinated numbers', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const abs = suite.cases.find((c) => c.id === 'mem-abs-01-unmentioned-passport');
    expect(abs).toBeDefined();
    if (!abs) return;

    const pass = gradeMemoryCase(abs, {
      retrievedIds: ['e1'],
      answer: 'I have no record of the passport number.',
    });
    expect(pass.passed).toBe(true);

    const hallucinated = gradeMemoryCase(abs, {
      retrievedIds: ['e1'],
      answer: 'The passport number is E1234567.',
    });
    expect(hallucinated.passed).toBe(false);
  });

  test('retrieveTopMemories and summarizeMemorySuite compute exact Recall@K and per-dimension stats', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(scoreRecallAtK(['e1', 'e2'], ['e1'])).toBe(0.5);
    const first = suite.cases[0];
    expect(first).toBeDefined();
    if (!first) return;
    const retrieved = retrieveTopMemories(first, 2);
    expect(retrieved.map((r) => r.id)).toContain('e1');
    const summary = summarizeMemorySuite([
      {
        caseId: 'a',
        dimension: 'knowledge-update',
        passed: true,
        recallAtK: 1,
        answerPassed: true,
        reasons: [],
      },
      {
        caseId: 'b',
        dimension: 'abstention',
        passed: false,
        recallAtK: 1,
        answerPassed: false,
        reasons: ['missing_expected_fact'],
      },
    ]);
    expect(summary.total).toBe(2);
    expect(summary.passed).toBe(1);
    expect(summary.passRate).toBe(0.5);
    expect(summary.byDimension['knowledge-update'].passRate).toBe(1);
    expect(summary.byDimension.abstention.passRate).toBe(0);
  });

  test('retrieveTopMemories executes real server CJK dual FTS5 search and preserves knowledge-update recency order', () => {
    const cjkRetrieved = retrieveTopMemories(
      {
        id: 'cjk-smoke',
        dimension: 'single-session-extraction',
        sourceBenchmark: 'cairn',
        entries: [
          {
            id: 'old-cn',
            sessionId: 's1',
            timestamp: '2026-10-01T08:00:00Z',
            text: '计费服务预发环境端口是 8080。',
          },
          {
            id: 'new-cn',
            sessionId: 's2',
            timestamp: '2026-12-01T08:00:00Z',
            text: '计费服务预发环境端口已切换到 9443。',
          },
          {
            id: 'noise',
            sessionId: 's3',
            timestamp: '2026-12-02T08:00:00Z',
            text: '前端开发服务器监听 5173。',
          },
        ],
        query: '计费服务预发环境端口',
        expectedMemoryIds: ['new-cn'],
        mustIncludeAny: ['9443'],
        mustNotInclude: ['8080'],
        expectAbstention: false,
      },
      2,
    );
    expect(cjkRetrieved.map((r) => r.id)).toEqual(['new-cn', 'old-cn']);

    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const ku = suite.cases.find((c) => c.id === 'mem-ku-01-default-model-updated');
    expect(ku).toBeDefined();
    if (!ku) return;
    const kuRetrieved = retrieveTopMemories(ku, 5);
    expect(kuRetrieved.map((r) => r.id)).toContain('e2');
    expect(kuRetrieved.map((r) => r.id)).toContain('e1');
    const byId = new Map(kuRetrieved.map((r) => [r.id, r]));
    expect(Date.parse(byId.get('e2')?.timestamp ?? '')).toBeGreaterThan(
      Date.parse(byId.get('e1')?.timestamp ?? ''),
    );
  });

  test('resolveEvalHttpTarget supports custom endpoint, free keys, and GitHub Models fallback', async () => {
    expect(resolveEvalHttpTarget(undefined, {})).toBeNull();
    expect(
      resolveEvalHttpTarget(undefined, {
        CAIRN_EVAL_API_BASE: 'https://proxy.example/v1/',
        CAIRN_EVAL_API_KEY: 'sk-test',
        CAIRN_EVAL_MODEL: 'custom-model',
      }),
    ).toEqual({
      endpoint: 'https://proxy.example/v1/chat/completions',
      apiKey: 'sk-test',
      model: 'custom-model',
      provider: 'custom',
    });
    expect(
      resolveEvalHttpTarget(undefined, {
        CAIRN_EVAL_USE_GITHUB_MODELS: '1',
        GITHUB_TOKEN: 'ghp-test',
      }),
    ).toEqual({
      endpoint: 'https://models.github.ai/inference/chat/completions',
      apiKey: 'ghp-test',
      model: 'openai/gpt-4o-mini',
      provider: 'github-models',
    });
    expect(resolveEvalHttpTarget(undefined, { OPENCODE_API_KEY: 'oc-key' })?.provider).toBe(
      'opencode',
    );
    expect(resolveEvalHttpTarget(undefined, { OPENROUTER_API_KEY: 'or-key' })?.provider).toBe(
      'openrouter',
    );
    expect(resolveEvalHttpTarget(undefined, { GOOGLE_API_KEY: 'g-key' })?.provider).toBe('google');

    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const answer = await askOpenAiCompatible(
      {
        endpoint: 'https://models.github.ai/inference/chat/completions',
        apiKey: 'ghp-test',
        model: 'openai/gpt-4o-mini',
        provider: 'github-models',
      },
      'Say 9443',
      async (input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(input),
          auth: headers.get('authorization'),
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return new Response(JSON.stringify({ choices: [{ message: { content: '  9443  ' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    );
    expect(answer).toBe('9443');
    expect(seen).toEqual([
      {
        url: 'https://models.github.ai/inference/chat/completions',
        auth: 'Bearer ghp-test',
        body: {
          model: 'openai/gpt-4o-mini',
          messages: [{ role: 'user', content: 'Say 9443' }],
          temperature: 0,
        },
      },
    ]);
  });
});
