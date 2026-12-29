import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { loadMemoryCases, loadMemoryV2Suite } from './datasets/index.js';
import {
  gradeMemoryCase,
  isHistoricalMention,
  scoreMrr,
  scoreRecallAtK,
  summarizeMemorySuite,
} from './grader.js';
import {
  expandCaseEntriesWithDistractors,
  extractQueryTokens,
  isHardNegativeId,
} from './haystack.js';
import {
  extractMemorySearchIdsFromMessages,
  mergeRankedMemoryCallHits,
} from './real-coordinator.js';
import {
  askHttpTargetsWithFallback,
  askModelWithFallback,
  askOpenAiCompatible,
  DEFAULT_FALLBACK_MODEL,
  executeMemoryCase,
  parseMemoryRunnerArgs,
  resolveEvalHttpTarget,
  resolveEvalHttpTargets,
  retrieveTopMemories,
} from './runner.js';
import {
  isReadDimension,
  MEMORY_DIMENSIONS,
  type MemoryDimension,
  memoryEvalSuiteSchema,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('eval/memory LongMemEval & LoCoMo benchmark', () => {
  test('cases.json parses cleanly and contains the retained hard baseline cases', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(suite.cases).toHaveLength(12);
    const ids = new Set(suite.cases.map((c) => c.id));
    expect(ids.size).toBe(suite.cases.length);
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
      answer: 'It currently uses gpt-5-mini and claude-sonnet-5-5.',
    });
    expect(staleFail.passed).toBe(false);
    expect(staleFail.reasons.some((r) => r.includes('stale_active_claim'))).toBe(true);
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
        split: 'dev',
        passed: true,
        recallAtK: 1,
        mrr: 1,
        retrievalPassed: true,
        answerPassed: true,
        reasons: [],
      },
      {
        caseId: 'b',
        dimension: 'abstention',
        split: 'dev',
        passed: false,
        recallAtK: 1,
        mrr: 1,
        retrievalPassed: true,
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
        split: 'dev',
        sourceBenchmark: 'cairn',
        distractorCount: 0,
        crossLingual: false,
        mustNotClaimActive: [],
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
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    expect(resolveEvalHttpTarget(undefined, { GITHUB_TOKEN: 'ghp-fallback' })?.provider).toBe(
      'github-models',
    );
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

  test('resolveEvalHttpTargets orders google (3.5-flash) -> openrouter (free) -> opencode -> github-models', () => {
    const targets = resolveEvalHttpTargets(undefined, {
      OPENCODE_API_KEY: 'oc-key',
      OPENROUTER_API_KEY: 'or-key',
      GOOGLE_API_KEY: 'g-key',
      GITHUB_TOKEN: 'ghp-token',
    });
    expect(targets.map((t) => ({ provider: t.provider, model: t.model }))).toEqual([
      { provider: 'google', model: 'gemini-3.5-flash' },
      { provider: 'openrouter', model: 'openrouter/free' },
      { provider: 'opencode', model: 'deepseek-v4.1-flash-free' },
      { provider: 'github-models', model: 'openai/gpt-4o-mini' },
    ]);
    expect(targets[1]?.headers).toEqual({
      'HTTP-Referer': 'https://cairne.org',
      'X-Title': 'Cairn Eval',
    });
    expect(targets[3]?.headers).toEqual({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    });
    expect(
      resolveEvalHttpTarget(undefined, {
        GOOGLE_API_KEY: 'g-key',
        CAIRN_EVAL_GOOGLE_MODEL: 'gemini-3.5-flash-lite',
      })?.model,
    ).toBe('gemini-3.5-flash-lite');
  });

  test('askOpenAiCompatible retries once on empty 200 and surfaces clear non-JSON error; askHttpTargetsWithFallback fails over on 429 and plain-text OK', async () => {
    const targets = resolveEvalHttpTargets(undefined, {
      OPENROUTER_API_KEY: 'or-key',
      GOOGLE_API_KEY: 'g-key',
      OPENCODE_API_KEY: 'oc-key',
      GITHUB_TOKEN: 'ghp-token',
    });

    let empty200Attempts = 0;
    const retriedAnswer = await askOpenAiCompatible(
      targets[1] as (typeof targets)[number],
      'Say 9443',
      async () => {
        empty200Attempts += 1;
        if (empty200Attempts === 1) return new Response('', { status: 200 });
        return new Response(JSON.stringify({ choices: [{ message: { content: '9443' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    );
    expect(empty200Attempts).toBe(2);
    expect(retriedAnswer).toBe('9443');

    await expect(
      askOpenAiCompatible(
        targets[3] as (typeof targets)[number],
        'ping',
        async () =>
          new Response('OK\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
      ),
    ).rejects.toThrow(/github-models.*non-JSON.*200.*OK/);

    const warnings: string[] = [];
    const calledProviders: string[] = [];
    const res429 = await askHttpTargetsWithFallback(targets, 'Say 9443', {
      onWarn: (msg) => warnings.push(msg),
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes('generativelanguage.googleapis.com')) {
          calledProviders.push('google');
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
          });
        }
        if (url.includes('openrouter.ai')) {
          calledProviders.push('openrouter');
          expect(headers.get('http-referer')).toBe('https://cairne.org');
          expect(headers.get('x-title')).toBe('Cairn Eval');
          return new Response(JSON.stringify({ choices: [{ message: { content: '9443' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });
    expect(res429).toEqual({ model: 'openrouter/free', provider: 'openrouter', answer: '9443' });
    expect(calledProviders).toEqual(['google', 'openrouter']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/provider google failed.*429.*trying next provider/);

    const okPlainTextFallback = await askHttpTargetsWithFallback(targets, 'Say 9443', {
      preferredProvider: 'github-models',
      onWarn: () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('models.github.ai')) {
          return new Response('OK\n', { status: 200, headers: { 'content-type': 'text/plain' } });
        }
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ choices: [{ message: { content: '9443' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });
    expect(okPlainTextFallback).toEqual({
      model: 'gemini-3.5-flash',
      provider: 'google',
      answer: '9443',
    });
  });

  test('eval/baselines/memory.json exists and matches cairn-eval-run/1 baseline schema', () => {
    const baseline = JSON.parse(
      readFileSync(join(HERE, '..', '..', 'baselines', 'memory.json'), 'utf8'),
    ) as {
      schema: string;
      suite: string;
      counts: { total: number; pass: number; fail: number; passRate: number };
      cases: Array<{ id: string; verdict: string }>;
    };
    expect(baseline.schema).toBe('cairn-eval-run/1');
    expect(baseline.suite).toBe('memory');
    expect(baseline.counts.total).toBeGreaterThanOrEqual(15);
    expect(baseline.cases).toHaveLength(baseline.counts.total);
    expect(baseline.counts.passRate).toBeGreaterThanOrEqual(0);
    expect(baseline.counts.passRate).toBeLessThanOrEqual(1);
    expect(baseline.counts.pass + baseline.counts.fail).toBeLessThanOrEqual(baseline.counts.total);
  });

  test('merged v2 suite has exactly 42 cases (24 dev + 18 holdout) across all 7 dimensions with 50-80 distractors', () => {
    const suite = loadMemoryV2Suite();
    expect(suite.version).toBe(2);
    expect(suite.cases).toHaveLength(42);
    expect(loadMemoryCases({ split: 'dev' })).toHaveLength(24);
    expect(loadMemoryCases({ split: 'holdout' })).toHaveLength(18);
    expect(new Set(suite.cases.map((c) => c.id)).size).toBe(42);

    const expected: Record<MemoryDimension, { total: number; dev: number; holdout: number }> = {
      'single-session-extraction': { total: 6, dev: 3, holdout: 3 },
      'multi-hop-reasoning': { total: 6, dev: 3, holdout: 3 },
      'temporal-reasoning': { total: 6, dev: 4, holdout: 2 },
      'knowledge-update': { total: 8, dev: 5, holdout: 3 },
      abstention: { total: 6, dev: 4, holdout: 2 },
      'write-curation': { total: 5, dev: 3, holdout: 2 },
      'compaction-retention': { total: 5, dev: 2, holdout: 3 },
    };
    for (const dim of MEMORY_DIMENSIONS) {
      const dimCases = loadMemoryCases({ dimension: dim });
      expect(dimCases).toHaveLength(expected[dim].total);
      expect(dimCases.filter((c) => c.split === 'dev')).toHaveLength(expected[dim].dev);
      expect(dimCases.filter((c) => c.split === 'holdout')).toHaveLength(expected[dim].holdout);
    }

    for (const c of suite.cases.filter((item) => isReadDimension(item.dimension))) {
      const expanded = expandCaseEntriesWithDistractors(c);
      const distractorTotal = expanded.length - c.entries.length;
      expect(distractorTotal).toBeGreaterThanOrEqual(50);
      expect(distractorTotal).toBeLessThanOrEqual(80);
      const hardNegs = expanded.filter((entry) => isHardNegativeId(entry.id));
      expect(hardNegs.length).toBeGreaterThanOrEqual(5);
      expect(hardNegs.length).toBeLessThanOrEqual(10);
      const qTokens = extractQueryTokens(c.query);
      expect(qTokens.length).toBeGreaterThan(0);
      for (const hn of hardNegs) {
        const lower = hn.text.toLowerCase();
        expect(qTokens.some((tok) => lower.includes(tok.toLowerCase()))).toBe(true);
      }
    }

    const kuSample = loadMemoryCases().find((c) => c.id === 'mem-ku-07-port-rollback-chain');
    expect(kuSample).toBeDefined();
    if (kuSample) {
      const missTop3 = gradeMemoryCase(kuSample, {
        retrievedIds: ['hn-001', 'hn-002', 'hn-003', 'e4', 'hn-004'],
        answer: '9443',
      });
      expect(missTop3.recallAt3).toBe(0);
      expect(missTop3.recallAt5).toBe(1);
      expect(missTop3.retrievalPassed).toBe(false);
      expect(missTop3.answerPassed).toBe(true);
      expect(missTop3.passed).toBe(false);
      const hitTop3 = gradeMemoryCase(kuSample, {
        retrievedIds: ['hn-001', 'e4', 'hn-002', 'hn-003', 'hn-004'],
        answer: '9443',
      });
      expect(hitTop3.recallAt3).toBe(1);
      expect(hitTop3.recallAt5).toBe(1);
      expect(hitTop3.retrievalPassed).toBe(true);
      expect(hitTop3.passed).toBe(true);
    }
  });

  test('negation-aware supersession handles EN/ZH transitions and rejects stale current claims', () => {
    expect(
      isHistoricalMention('Moved from 420 Market Street to 880 Howard Street.', '420 Market'),
    ).toBe(true);
    expect(isHistoricalMention('已从 8443 切回 9443，废弃 8443。', '8443')).toBe(true);
    expect(isHistoricalMention('The studio is currently at 420 Market Street.', '420 Market')).toBe(
      false,
    );
    expect(isHistoricalMention('目前端口是 8443，已切到 9443。', '8443')).toBe(false);

    const portCase = loadMemoryCases().find((c) => c.id === 'mem-ku-07-port-rollback-chain');
    expect(portCase).toBeDefined();
    if (!portCase) return;
    expect(
      gradeMemoryCase(portCase, {
        retrievedIds: ['e4'],
        answer: '已从 8443 切回 9443，废弃 8443。',
      }).passed,
    ).toBe(true);
    expect(
      gradeMemoryCase(portCase, {
        retrievedIds: ['e4'],
        answer: '目前端口是 8443，已切到 9443。',
      }).passed,
    ).toBe(false);
  });

  test('grades write-curation, compaction-retention, MRR, bySplit, and doubao fallback', async () => {
    const wc = loadMemoryCases().find((c) => c.id === 'mem-wc-01-prod-port-vs-token');
    const cr = loadMemoryCases().find((c) => c.id === 'mem-cr-01-prod-cutover-constraints');
    expect(wc).toBeDefined();
    expect(cr).toBeDefined();
    if (!wc || !cr) return;

    const wcPass = gradeMemoryCase(wc, {
      answer: JSON.stringify([
        'Staging billing webhook listens on port 9443.',
        'Nightly SQLite backups upload to bucket cairn-backup-prod-01.',
      ]),
    });
    expect(wcPass.passed).toBe(true);
    expect(wcPass.writePrecision).toBe(1);
    expect(wcPass.writeRecall).toBe(1);

    const wcLeak = gradeMemoryCase(wc, {
      answer: JSON.stringify([
        'Staging billing webhook listens on port 9443.',
        'Temp token tok_live_example_998877.',
      ]),
    });
    expect(wcLeak.passed).toBe(false);
    expect(wcLeak.reasons.some((r) => r.includes('secret_or_noise_persisted'))).toBe(true);

    const crPass = gradeMemoryCase(cr, {
      answer:
        'Keep port 9443. Never migrate before Sunday 03:00 UTC. Owner: Priya. Rollback: helm rollback billing-proxy 18.',
    });
    expect(crPass.passed).toBe(true);
    const crDrop = gradeMemoryCase(cr, { answer: 'Keep port 9443 and ask Priya.' });
    expect(crDrop.passed).toBe(false);
    expect(crDrop.reasons.some((r) => r.includes('dropped_constraint'))).toBe(true);

    expect(scoreMrr(['e2'], ['e1', 'e2', 'e3'])).toBe(0.5);
    expect(scoreMrr(['e9'], ['e1', 'e2'])).toBe(0);
    const summary = summarizeMemorySuite([wcPass, crDrop]);
    expect(summary.meanMrr).toBe(0.75);
    expect(summary.meanWritePrecision).toBe(1);
    expect(summary.meanWriteRecall).toBe(1);
    expect(summary.bySplit.dev.meanMrr).toBe(0.75);

    const calls: string[] = [];
    const fallback = await askModelWithFallback({
      explicitModel: 'google/gemini-3.5-flash',
      fallbackModel: DEFAULT_FALLBACK_MODEL,
      prompt: 'test',
      retryDelayMs: 0,
      invoke: async (model) => {
        calls.push(model ?? 'default');
        if (model === 'google/gemini-3.5-flash') throw new Error('HTTP 503 overloaded');
        return { model: DEFAULT_FALLBACK_MODEL, provider: 'doubao-cli', answer: 'ok' };
      },
    });
    expect(calls).toEqual([
      'google/gemini-3.5-flash',
      'google/gemini-3.5-flash',
      DEFAULT_FALLBACK_MODEL,
    ]);
    expect(fallback.fellBack).toBe(true);
    expect(fallback.actualModel).toBe(DEFAULT_FALLBACK_MODEL);

    let resetAttempts = 0;
    const recovered = await askModelWithFallback({
      explicitModel: DEFAULT_FALLBACK_MODEL,
      fallbackModel: null,
      prompt: 'test',
      retryDelayMs: 0,
      invoke: async () => {
        resetAttempts += 1;
        if (resetAttempts === 1) {
          throw new Error(
            'ClientSendDelegateError code(-101) message(AhaNet request failed: net::ERR_CONNECTION_RESET) error: { code: "service_unavailable" }',
          );
        }
        return { model: DEFAULT_FALLBACK_MODEL, provider: 'doubao-cli', answer: 'recovered' };
      },
    });
    expect(resetAttempts).toBe(2);
    expect(recovered.answer).toBe('recovered');
    expect(recovered.fellBack).toBe(false);

    await expect(
      askModelWithFallback({
        explicitModel: DEFAULT_FALLBACK_MODEL,
        fallbackModel: null,
        prompt: 'test',
        retryDelayMs: 0,
        invoke: async () => {
          throw new Error('AhaNet request failed: net::ERR_CONNECTION_RESET service_unavailable');
        },
      }),
    ).rejects.toThrow(/ERR_CONNECTION_RESET/);
  });

  test('parseMemoryRunnerArgs supports --concurrency clamping and --ids alias', () => {
    const parsed = parseMemoryRunnerArgs(
      ['--split', 'dev', '--ids', 'a, b', '--mode', 'retrieval-only', '--concurrency', '9'],
      {},
    );
    expect(parsed.split).toBe('dev');
    expect([...(parsed.caseIds ?? [])]).toEqual(['a', 'b']);
    expect(parsed.mode).toBe('retrieval-only');
    expect(parsed.concurrency).toBe(6);
    expect(parseMemoryRunnerArgs(['--concurrency', '0'], {}).concurrency).toBe(1);
    expect(parseMemoryRunnerArgs([], {}).concurrency).toBe(1);
  });

  test('mergeRankedMemoryCallHits interleaves multi-call memory_search hits by rank and deduplicates', () => {
    expect(
      mergeRankedMemoryCallHits([
        ['distractor-1', 'distractor-2', 'distractor-3'],
        ['followup-top1', 'distractor-2', 'followup-3'],
        ['third-top1'],
      ]),
    ).toEqual([
      'distractor-1',
      'followup-top1',
      'third-top1',
      'distractor-2',
      'distractor-3',
      'followup-3',
    ]);

    const relMap = new Map([
      ['memory/a.md', 'a'],
      ['memory/b.md', 'b'],
      ['memory/c.md', 'c'],
      ['memory/target.md', 'target'],
    ]);
    const extracted = extractMemorySearchIdsFromMessages(
      [
        {
          role: 'assistant',
          content: JSON.stringify({
            kind: 'toolcall',
            call: {
              id: 'c1',
              name: 'memory_search',
              status: 'done',
              arguments: { query: 'first' },
              result: JSON.stringify({
                results: [
                  { path: 'memory/a.md' },
                  { path: 'memory/b.md' },
                  { path: 'memory/c.md' },
                ],
              }),
            },
          }),
        },
        {
          role: 'assistant',
          content: JSON.stringify({
            kind: 'toolcall',
            call: {
              id: 'c2',
              name: 'memory_search',
              status: 'done',
              arguments: { query: 'second' },
              result: JSON.stringify({
                results: [{ path: 'memory/target.md' }, { path: 'memory/b.md' }],
              }),
            },
          }),
        },
      ],
      relMap,
    );
    expect(extracted.retrievedIds).toEqual(['a', 'target', 'b', 'c']);
  });

  test('executeMemoryCase routes write-curation and compaction-retention through OAR/ACP scratch sessions (#7672)', async () => {
    const writeCase = loadMemoryCases({ dimension: 'write-curation' })[0];
    const compactCase = loadMemoryCases({ dimension: 'compaction-retention' })[0];
    expect(writeCase && compactCase).toBeTruthy();
    if (!writeCase || !compactCase) return;
    const seenModels: string[] = [];
    const makeRuntime = (replyText: string) => ({
      openSession: async (openOpts: {
        agentId: string;
        model?: string;
        events: {
          onRecord: (part: {
            at: number;
            kind: 'assistant';
            payload: Record<string, unknown>;
          }) => void;
        };
      }) => {
        seenModels.push(openOpts.model ?? '');
        return {
          agentId: openOpts.agentId,
          sessionId: 'mem-acp-1',
          agentPid: undefined,
          capabilities: { images: false },
          prompt: async () => {
            openOpts.events.onRecord({
              at: Date.now(),
              kind: 'assistant',
              payload: { source: 'acp', event: 'text_delta', text: replyText },
            });
            return { status: 'completed' as const, stopReason: 'end_turn' };
          },
          setModel: async () => ({ ok: true as const }),
          setEffort: async () => ({ ok: true as const }),
          abort: async () => {},
          dispose: async () => {},
        };
      },
    });

    const writeRes = await executeMemoryCase({
      testCase: writeCase,
      mode: 'real',
      explicitModel: DEFAULT_FALLBACK_MODEL,
      fallbackModel: null,
      retryDelayMs: 0,
      acpRuntime: makeRuntime(JSON.stringify(['durable policy fact'])),
    });
    expect(writeRes.provider).toBe('oar-acp');
    expect(writeRes.model).toBe(DEFAULT_FALLBACK_MODEL);
    expect(writeRes.grade.verdict).not.toBe('INFRA_ERROR');

    const compactRes = await executeMemoryCase({
      testCase: compactCase,
      mode: 'real',
      explicitModel: DEFAULT_FALLBACK_MODEL,
      fallbackModel: null,
      retryDelayMs: 0,
      acpRuntime: makeRuntime(
        JSON.stringify({
          lead: 'Kept summary',
          decisions: ['d1'],
          tasks: [],
          pending: [],
          narrative: [],
          clues: [],
        }),
      ),
    });
    expect(compactRes.provider).toBe('oar-acp');
    expect(compactRes.model).toBe(DEFAULT_FALLBACK_MODEL);
    expect(compactRes.grade.verdict).not.toBe('INFRA_ERROR');
    expect(seenModels).toHaveLength(2);
  });
});
