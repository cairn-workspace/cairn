import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { renderHtmlReport } from './html-report.js';
import {
  buildAuditReport,
  buildBehaviorInvocation,
  buildEvidenceFromReports,
  buildSimpleSuiteInvocation,
  compareReports,
  DEFAULT_MODEL,
  type EvalRunReport,
  extractEvidenceSamples,
  helpUsage,
  listSuites,
  main,
  normalizeBehaviorReport,
  normalizeSuiteResults,
  parseCsvIds,
  readRunnerOutputOrThrow,
  runCoreSuites,
} from './index.js';

describe('cairn eval CLI', () => {
  test('audit and list inspect real eval datasets and dev/holdout splits', () => {
    expect(DEFAULT_MODEL).toBe('doubao/person-deepseek-v4-1-flash-261017');
    const audit = buildAuditReport();
    expect(audit.suites.deterministicTests.totalConfigured).toBe(13);
    expect(audit.suites.coordinator.count).toBe(74);
    expect(audit.suites.coordinator.splits).toEqual({ dev: 45, holdout: 29 });
    expect(audit.suites.coordinator.chain).toBe('real-server-coordinator');
    expect(audit.suites.coordinator.mode).toBe('live');
    expect(audit.suites.memory.count).toBe(42);
    expect(audit.suites.memory.splits).toEqual({ dev: 24, holdout: 18 });
    expect(audit.suites.memory.chain).toBe('real-fts5-plus-real-services');
    expect(audit.suites.memory.mode).toBe('live');
    expect(audit.suites.workerTools.count).toBe(24);
    expect(audit.suites.workerTools.chain).toBe('real-cli-sandbox');
    expect(audit.suites.workerTools.mode).toBe('live');
    expect(audit.suites.selfEvolution.count).toBe(10);
    expect(audit.suites.selfEvolution.splits).toEqual({ dev: 6, holdout: 4 });
    expect(audit.suites.selfEvolution.chain).toBe('real-cli-sandbox');
    expect(audit.suites.selfEvolution.mode).toBe('live');
    expect(audit.suites.replyDrawing.count).toBe(16);
    expect(audit.suites.replyDrawing.splits).toEqual({ dev: 10, holdout: 6 });
    expect(audit.suites.replyDrawing.chain).toBe('real-server-coordinator');
    expect(audit.suites.replyDrawing.mode).toBe('live');
    expect(audit.suites.suggestReplies.count).toBe(8);
    expect(audit.suites.suggestReplies.splits).toEqual({ dev: 5, holdout: 3 });
    expect(audit.suites.suggestReplies.chain).toBe('real-server-coordinator');
    expect(audit.suites.suggestReplies.mode).toBe('live');
    expect(audit.suites.connectorsMcp.count).toBe(10);
    expect(audit.suites.connectorsMcp.splits).toEqual({ dev: 6, holdout: 4 });
    expect(audit.suites.connectorsMcp.chain).toBe('real-server-coordinator');
    expect(audit.suites.connectorsMcp.mode).toBe('live');
    expect(audit.suites.deliveryAndChannels.count).toBe(14);
    expect(audit.suites.deliveryAndChannels.splits).toEqual({ dev: 8, holdout: 6 });
    expect(audit.suites.deliveryAndChannels.chain).toBe('real-server-coordinator');
    expect(audit.suites.deliveryAndChannels.mode).toBe('live');
    expect((audit.suites as { htmlGate?: { status: string; checks: number } }).htmlGate).toEqual({
      status: 'Implemented',
      checks: 5,
    });

    const suites = listSuites();
    expect(suites.map((s) => s.name)).toEqual([
      'deterministic',
      'security',
      'smoke',
      'coordinator',
      'memory',
      'worker-tools',
      'self-evolution',
      'reply-drawing',
      'suggest-replies',
      'connectors-mcp',
      'delivery-and-channels',
    ]);
    const byName = new Map(suites.map((s) => [s.name, s]));
    expect(byName.get('coordinator')).toMatchObject({
      mode: 'live',
      chain: 'real-server-coordinator',
      caseCount: 74,
    });
    expect(byName.get('memory')).toMatchObject({
      mode: 'live',
      chain: 'real-fts5-plus-real-services',
      caseCount: 42,
    });
    expect(byName.get('connectors-mcp')).toMatchObject({
      mode: 'live',
      chain: 'real-server-coordinator',
      caseCount: 10,
    });
    expect(byName.get('delivery-and-channels')).toMatchObject({
      mode: 'live',
      chain: 'real-server-coordinator',
      caseCount: 14,
    });
    expect(byName.get('worker-tools')).toMatchObject({
      mode: 'live',
      chain: 'real-cli-sandbox',
      caseCount: 24,
    });
    expect(byName.get('self-evolution')).toMatchObject({
      mode: 'live',
      chain: 'real-cli-sandbox',
      caseCount: 10,
    });
    expect(byName.get('reply-drawing')).toMatchObject({
      mode: 'live',
      chain: 'real-server-coordinator',
      caseCount: 16,
    });
    expect(byName.get('suggest-replies')).toMatchObject({
      mode: 'live',
      chain: 'real-server-coordinator',
      caseCount: 8,
    });
  });

  test('normalizeBehaviorReport separates PASS, FAIL, INFRA_ERROR and computes dev/holdout splits', () => {
    const report = normalizeBehaviorReport(
      {
        model: 'opencode/deepseek-v4.1-flash-free',
        skippedForGaps: [{ caseId: 'x' }],
        trials: [
          { caseId: 'c1', split: 'dev', pillar: 'clarify', passed: true, tokens: 100, wallMs: 500 },
          {
            caseId: 'c2',
            split: 'holdout',
            pillar: 'reflect',
            passed: false,
            failures: ['missed-tool'],
          },
          {
            caseId: 'c3',
            split: 'holdout',
            pillar: 'reflect',
            passed: false,
            incomplete: true,
            failures: ['incomplete'],
          },
        ],
      },
      'behavior',
      'abc1234',
    );
    expect(report.counts).toEqual({
      total: 3,
      pass: 1,
      fail: 1,
      infraError: 1,
      inconclusive: 0,
      passRate: 0.5,
    });
    expect(report.splits?.dev?.passRate).toBe(1);
    expect(report.splits?.holdout?.fail).toBe(1);
    expect(report.splits?.holdout?.infraError).toBe(1);
  });

  test('compareReports flags regressions and CLI returns exit 1 on regression', () => {
    const base: EvalRunReport = {
      schema: 'cairn-eval-run/1',
      generatedAt: '2026-12-20T00:00:00Z',
      gitSha: 'base111',
      suite: 'behavior',
      mode: 'live',
      model: 'test-model',
      counts: { total: 2, pass: 1, fail: 1, infraError: 0, inconclusive: 0, passRate: 0.5 },
      cases: [
        { id: 'case-a', verdict: 'PASS', reasons: [] },
        { id: 'case-b', verdict: 'FAIL', reasons: ['old-bug'] },
      ],
    };
    const regressed: EvalRunReport = {
      ...base,
      gitSha: 'curr222',
      counts: { total: 2, pass: 1, fail: 1, infraError: 0, inconclusive: 0, passRate: 0.5 },
      cases: [
        { id: 'case-a', verdict: 'FAIL', reasons: ['regressed'] },
        { id: 'case-b', verdict: 'PASS', reasons: [] },
      ],
    };
    const improved: EvalRunReport = {
      ...base,
      gitSha: 'curr333',
      counts: { total: 2, pass: 2, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
      cases: [
        { id: 'case-a', verdict: 'PASS', reasons: [] },
        { id: 'case-b', verdict: 'PASS', reasons: [] },
      ],
    };

    const cmpReg = compareReports(base, regressed);
    assert.equal(cmpReg.hasRegression, true);
    assert.equal(cmpReg.regressionsCount, 1);
    assert.equal(cmpReg.improvementsCount, 1);

    const tmp = mkdtempSync('/tmp/cairn-eval-cli-test-');
    try {
      mkdirSync(tmp, { recursive: true });
      const bf = join(tmp, 'base.json');
      const rf = join(tmp, 'reg.json');
      const imf = join(tmp, 'imp.json');
      writeFileSync(bf, JSON.stringify(base));
      writeFileSync(rf, JSON.stringify(regressed));
      writeFileSync(imf, JSON.stringify(improved));
      expect(main(['compare', '--baseline', bf, '--run', rf])).toBe(1);
      expect(main(['compare', '--baseline', bf, '--run', imf])).toBe(0);
      expect(existsSync(bf)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('report generates escaped interactive HTML with splits, calibration tags, and comparisons', () => {
    const devHoldoutRun: EvalRunReport = {
      schema: 'cairn-eval-run/1',
      generatedAt: '2026-12-20T00:00:00Z',
      gitSha: 'deadbeef1234',
      suite: 'behavior',
      mode: 'live',
      model: 'claude/haiku',
      counts: { total: 2, pass: 1, fail: 1, infraError: 0, inconclusive: 0, passRate: 0.5 },
      splits: {
        dev: { total: 1, pass: 1, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
        holdout: { total: 1, pass: 0, fail: 1, infraError: 0, inconclusive: 0, passRate: 0 },
      },
      cases: [
        { id: 'c1', split: 'dev', category: 'clarify', verdict: 'PASS', reasons: [] },
        {
          id: '<script>alert(1)</script>',
          split: 'holdout',
          category: 'reflect',
          verdict: 'FAIL',
          reasons: ['missed-tool'],
        },
      ],
    };
    const cmp = compareReports(devHoldoutRun, {
      ...devHoldoutRun,
      gitSha: 'cafebabe5678',
      counts: { total: 2, pass: 2, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
      cases: [
        { id: 'c1', split: 'dev', category: 'clarify', verdict: 'PASS', reasons: [] },
        { id: 'c2', split: 'holdout', category: 'reflect', verdict: 'PASS', reasons: [] },
      ],
    });
    const html = renderHtmlReport({
      title: 'Baseline V0',
      runs: [devHoldoutRun],
      comparisons: [cmp],
    });
    expect(html).toContain('总管调度 (Coordinator) [dev]');
    expect(html).toContain('总管调度 (Coordinator) [holdout]');
    expect(html).toContain('饱和 → 迁入回归并升难度');
    expect(html).toContain('基线对照（Baseline vs Current）');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const tmp = mkdtempSync('/tmp/cairn-eval-html-test-');
    try {
      const rFile = join(tmp, 'run.json');
      const hFile = join(tmp, 'report.html');
      writeFileSync(rFile, JSON.stringify(devHoldoutRun));
      expect(main(['report', '--runs', rFile, '--html', hFile])).toBe(0);
      expect(existsSync(hFile)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('renderHtmlReport renders Swiss editorial light/dark theme, inline SVG bars, expandable details, and strict XSS escaping without external CDNs', () => {
    const run: EvalRunReport = {
      schema: 'cairn-eval-run/1',
      generatedAt: '2026-12-25T07:21:53.959Z',
      gitSha: 'abcdef1234567890',
      suite: 'behavior',
      mode: 'live',
      model: 'deepseek/v3.2',
      counts: { total: 3, pass: 1, fail: 1, infraError: 1, inconclusive: 0, passRate: 0.5 },
      splits: {
        dev: { total: 2, pass: 1, fail: 1, infraError: 0, inconclusive: 0, passRate: 0.5 },
        holdout: { total: 1, pass: 0, fail: 0, infraError: 1, inconclusive: 0, passRate: 0 },
      },
      cases: [
        {
          id: 'case-pass-1',
          split: 'dev',
          category: 'clarify',
          verdict: 'PASS',
          reasons: [],
          tokens: 420,
          wallMs: 1250,
        },
        {
          id: 'case-xss-<img src=x onerror=alert(1)>',
          split: 'dev',
          category: 'reflect',
          verdict: 'FAIL',
          reasons: ['missed_tool:<script>alert("xss")</script>', 'bad_reply:"quoted" & <raw>'],
          tokens: 980,
          wallMs: 2450,
          trajectory: {
            toolCalls: [
              {
                name: 'steer_task',
                arguments: { todoId: 't1' },
                result: '<svg onload=alert(2)>err',
                isError: true,
              },
            ],
            createdTodos: [{ id: 'td1', project: 'cairn', title: 'Fix bug', phase: 'queued' }],
            replyTexts: ['<script>bad()</script>reply'],
            askQuestions: [],
            plainQuestions: [],
            ownerInterruptions: 1,
          },
        },
        {
          id: 'case-infra-1',
          split: 'holdout',
          category: 'self-debug',
          verdict: 'INFRA_ERROR',
          reasons: ['upstream_timeout'],
          wallMs: 30000,
        },
      ],
    };

    const html = renderHtmlReport({
      title: 'Swiss Baseline <script>evil()</script>',
      runs: [run],
    });

    expect(html).toContain('#fafafa');
    expect(html).toContain('#0c0d10');
    expect(html).toContain('#1d4ed8');
    expect(html).toContain('#60a5fa');
    expect(html).toContain('prefers-color-scheme: dark');
    expect(html).toContain('id="themeToggle"');
    expect(html).toContain('tabular-nums');

    expect(html).not.toContain('https://cdn.');
    expect(html).not.toContain('https://fonts.');
    expect(html).not.toMatch(/<(?:link|script)[^>]+(?:href|src)\s*=\s*["']https?:\/\//i);

    expect(html).toMatch(/<svg\b[^>]*class="pass-bar"[^>]*>[\s\S]*?<rect\b/);

    expect(html).toContain('data-filter="ALL"');
    expect(html).toContain('data-filter="FAIL"');
    expect(html).toContain('data-filter="PASS"');
    expect(html).toContain('data-filter="INFRA_ERROR"');
    expect(html).toContain('id="q"');

    expect(html).toContain('<details');
    expect(html).toContain('<summary');
    expect(html).toContain('980');
    expect(html).toContain('2450ms');
    expect(html).toContain('steer_task');
    expect(html).toContain('Fix bug');

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<svg onload=alert(2)>');
    expect(html).not.toContain('<script>evil()</script>');
    expect(html).not.toContain('<script>bad()</script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;svg onload=alert(2)&gt;');
  });
  test('normalizeBehaviorReport aggregates multi-repeat trials (pass^k, flaky) and retains toolCall results & replies', () => {
    const report = normalizeBehaviorReport(
      {
        model: 'claude/haiku',
        repeats: 3,
        trials: [
          {
            caseId: 'flaky-case',
            split: 'dev',
            pillar: 'direct-pass',
            repeatIndex: 0,
            passed: true,
            failures: [],
            ownerInterruptions: 0,
            tokens: 100,
            wallMs: 900,
            toolCalls: [{ name: 'steer_task', arguments: { todoId: 't1' }, result: '{"ok":true}' }],
            replyTexts: ['已补充进去。'],
          },
          {
            caseId: 'flaky-case',
            split: 'dev',
            pillar: 'direct-pass',
            repeatIndex: 1,
            passed: false,
            failures: ['too_many_interruptions:1>0'],
            ownerInterruptions: 1,
            tokens: 120,
            wallMs: 1100,
            toolCalls: [
              {
                name: 'steer_task',
                arguments: { todoId: 't1' },
                result: 'OAR session has no runner.',
                isError: true,
              },
            ],
            replyTexts: ['没有执行机，要我另建吗？'],
          },
          {
            caseId: 'flaky-case',
            split: 'dev',
            pillar: 'direct-pass',
            repeatIndex: 2,
            passed: true,
            failures: [],
            ownerInterruptions: 0,
            tokens: 110,
            wallMs: 1000,
            toolCalls: [{ name: 'steer_task', arguments: { todoId: 't1' }, result: '{"ok":true}' }],
            replyTexts: ['已补充。'],
          },
        ],
      },
      'behavior',
      'abc1234',
    );
    expect(report.counts.total).toBe(1);
    expect(report.counts.fail).toBe(1);
    expect(report.meta).toMatchObject({
      repeats: 3,
      passAtAnyCount: 1,
      flakyCount: 1,
      passAt1: 0.667,
      passAll: 0,
    });
    const item = report.cases[0];
    expect(item?.repeats).toEqual({
      total: 3,
      passed: 2,
      failed: 1,
      infraError: 0,
      passRate: 0.667,
    });
    expect(item?.reasons).toEqual(['too_many_interruptions:1>0 (1/3)']);
    expect(item?.trajectory?.toolCalls[0]?.result).toBe('OAR session has no runner.');
    expect(item?.trajectory?.toolCalls[0]?.isError).toBe(true);
    expect(item?.trials).toHaveLength(3);
  });

  test('help, cases listing, and intake bad-case deduplication work cleanly', () => {
    expect(main(['--help'])).toBe(0);
    expect(main(['cases', '--suite', 'unknown-suite'])).toBe(2);

    const tmp = mkdtempSync('/tmp/cairn-eval-intake-test-');
    try {
      const casesOut = join(tmp, 'cases.json');
      expect(
        main([
          'cases',
          '--suite',
          'coordinator',
          '--split',
          'dev',
          '--limit',
          '3',
          '--out',
          casesOut,
        ]),
      ).toBe(0);
      const parsedCases = JSON.parse(readFileSync(casesOut, 'utf8')) as {
        returned: number;
        cases: Array<{ suite: string; split: string }>;
      };
      expect(parsedCases.returned).toBe(3);
      expect(parsedCases.cases.every((c) => c.suite === 'coordinator' && c.split === 'dev')).toBe(
        true,
      );

      const memOut = join(tmp, 'memory-cases.json');
      expect(main(['cases', '--suite', 'memory', '--out', memOut])).toBe(0);
      const parsedMem = JSON.parse(readFileSync(memOut, 'utf8')) as {
        totalMatched: number;
        returned: number;
        cases: Array<{ suite: string; chain?: string }>;
      };
      expect(parsedMem.totalMatched).toBe(42);
      expect(parsedMem.returned).toBe(42);
      expect(
        parsedMem.cases.every(
          (c) => c.suite === 'memory' && c.chain === 'real-fts5-plus-real-services',
        ),
      ).toBe(true);

      const wtOut = join(tmp, 'worker-tools-cases.json');
      expect(main(['cases', '--suite', 'worker-tools', '--out', wtOut])).toBe(0);
      const parsedWt = JSON.parse(readFileSync(wtOut, 'utf8')) as {
        totalMatched: number;
        returned: number;
        cases: Array<{ suite: string; chain?: string }>;
      };
      expect(parsedWt.totalMatched).toBe(24);
      expect(parsedWt.returned).toBe(24);
      expect(
        parsedWt.cases.every((c) => c.suite === 'worker-tools' && c.chain === 'real-cli-sandbox'),
      ).toBe(true);

      const seOut = join(tmp, 'self-evolution-cases.json');
      expect(main(['cases', '--suite', 'self-evolution', '--out', seOut])).toBe(0);
      const parsedSe = JSON.parse(readFileSync(seOut, 'utf8')) as {
        totalMatched: number;
        cases: Array<{ id: string; suite: string; split?: string; chain?: string }>;
      };
      expect(parsedSe.totalMatched).toBe(10);
      expect(parsedSe.cases.filter((c) => c.split === 'dev')).toHaveLength(6);
      expect(parsedSe.cases.filter((c) => c.split === 'holdout')).toHaveLength(4);
      expect(
        parsedSe.cases.every((c) => c.suite === 'self-evolution' && c.chain === 'real-cli-sandbox'),
      ).toBe(true);

      const runFile = join(tmp, 'run.json');
      const queueFile = join(tmp, 'bad-cases.json');
      const intakeOut = join(tmp, 'intake.json');
      const report: EvalRunReport = {
        schema: 'cairn-eval-run/1',
        generatedAt: '2026-12-20T00:00:00Z',
        gitSha: 'sha111',
        suite: 'behavior',
        mode: 'live',
        model: 'claude/haiku',
        counts: { total: 3, pass: 1, fail: 1, infraError: 1, inconclusive: 0, passRate: 0.5 },
        cases: [
          { id: 'pass-case', split: 'dev', verdict: 'PASS', reasons: [] },
          {
            id: 'fail-case',
            split: 'dev',
            category: 'reflect',
            verdict: 'FAIL',
            reasons: ['missed-tool'],
          },
          { id: 'infra-case', split: 'holdout', verdict: 'INFRA_ERROR', reasons: ['timeout'] },
        ],
      };
      writeFileSync(runFile, JSON.stringify(report));

      expect(main(['intake', '--run', runFile, '--queue', queueFile, '--out', intakeOut])).toBe(0);
      const res1 = JSON.parse(readFileSync(intakeOut, 'utf8'));
      expect(res1).toMatchObject({ ok: true, added: 1, updated: 0, skippedInfra: 1, total: 1 });

      expect(main(['intake', '--run', runFile, '--queue', queueFile, '--out', intakeOut])).toBe(0);
      const res2 = JSON.parse(readFileSync(intakeOut, 'utf8'));
      expect(res2).toMatchObject({ ok: true, added: 0, updated: 1, skippedInfra: 1, total: 1 });

      const baselinesDir = join(tmp, 'baselines');
      const captureRaw = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          join(import.meta.dirname, 'index.ts'),
          'baseline',
          'capture',
          '--run',
          runFile,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, CAIRN_EVAL_BASELINES_DIR: baselinesDir },
        },
      );
      const captured = JSON.parse(captureRaw) as { saved: string };
      expect(captured.saved).toBe(join(baselinesDir, 'behavior.json'));
      expect(existsSync(captured.saved)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('forwards --ids and --fallback-model to behavior and simple suites', () => {
    expect(parseCsvIds('a, b, ,c')).toEqual(['a', 'b', 'c']);
    expect(parseCsvIds('  ')).toBeUndefined();
    expect(parseCsvIds(true)).toBeUndefined();

    const behaviorInv = buildBehaviorInvocation({
      split: 'dev',
      model: 'primary/m1',
      fallbackModel: 'fallback/m2',
      repeats: 2,
      concurrency: 3,
      ids: ['c1', 'c2'],
      tmpOut: '/tmp/behavior.json',
      baseEnv: {},
    });
    expect(behaviorInv.args).toContain('--ids');
    expect(behaviorInv.args).toContain('c1,c2');
    expect(behaviorInv.env.CAIRN_BEHAVIOR_MODEL).toBe('primary/m1');
    expect(behaviorInv.env.CAIRN_BEHAVIOR_FALLBACK_MODELS).toBe('fallback/m2');
    expect(behaviorInv.timeoutMs).toBe(90 * 60_000);

    const behaviorNoFallback = buildBehaviorInvocation({
      split: 'dev',
      model: 'primary/m1',
      fallbackModel: 'none',
      repeats: 1,
      concurrency: 1,
      tmpOut: '/tmp/behavior-none.json',
      baseEnv: {},
    });
    expect(behaviorNoFallback.env.CAIRN_BEHAVIOR_FALLBACK_MODELS).toBe('');
    expect(behaviorNoFallback.timeoutMs).toBe(60 * 60_000);

    const memoryInv = buildSimpleSuiteInvocation({
      suiteName: 'memory',
      model: undefined,
      fallbackModel: 'fallback/m2',
      split: 'dev',
      ids: ['m1', 'm2'],
      mode: 'retrieval-only',
      concurrency: 3,
      tmpOut: '/tmp/memory.json',
      baseEnv: {},
    });
    expect(memoryInv.env.CAIRN_EVAL_FALLBACK_MODEL).toBe('fallback/m2');
    expect(memoryInv.env.CAIRN_EVAL_MODEL).toBeUndefined();
    expect(memoryInv.args).toContain('--split');
    expect(memoryInv.args).toContain('dev');
    expect(memoryInv.args).toContain('--cases');
    expect(memoryInv.args).toContain('m1,m2');
    expect(memoryInv.args).toContain('--mode');
    expect(memoryInv.args).toContain('retrieval-only');
    expect(memoryInv.args).toContain('--concurrency');
    expect(memoryInv.args).toContain('3');
    expect(memoryInv.args).toContain('--fallback-model');

    const wtInv = buildSimpleSuiteInvocation({
      suiteName: 'worker-tools',
      model: 'doubao/m1',
      split: 'holdout',
      ids: ['w1'],
      repeats: 2,
      tmpOut: '/tmp/wt.json',
      baseEnv: {},
    });
    expect(wtInv.args).toContain('--ids');
    expect(wtInv.args).toContain('w1');
    expect(wtInv.args).toContain('--repeats');

    const seInv = buildSimpleSuiteInvocation({
      suiteName: 'self-evolution',
      model: 'm1',
      split: 'holdout',
      ids: ['SE-03', 'SE-08'],
      repeats: 2,
      tmpOut: '/tmp/se.json',
    });
    expect(seInv.args.join(' ')).toContain('suites/self-evolution/runner.ts');
    expect(seInv.args).toContain('--split');
    expect(seInv.args).toContain('--ids');
    expect(seInv.args).toContain('--repeats');
    expect(wtInv.args).toContain('2');

    const rdInv = buildSimpleSuiteInvocation({
      suiteName: 'reply-drawing',
      model: 'doubao/m1',
      ids: ['tcp-handshake'],
      repeats: 2,
      concurrency: 2,
      tmpOut: '/tmp/rd.json',
      baseEnv: {},
    });
    expect(rdInv.args.join(' ')).toContain('suites/reply-drawing/runner.ts');
    expect(rdInv.args).toContain('--concurrency');
    expect(rdInv.args).toContain('--ids');

    const srInv = buildSimpleSuiteInvocation({
      suiteName: 'suggest-replies',
      model: 'doubao/m1',
      fallbackModel: 'fallback/m2',
      split: 'holdout',
      ids: ['SR2'],
      repeats: 1,
      tmpOut: '/tmp/sr.json',
      baseEnv: {},
    });
    expect(srInv.args.join(' ')).toContain('suites/suggest-replies/runner.ts');
    expect(srInv.args).toContain('--split');
    expect(srInv.args).toContain('holdout');
    expect(srInv.args).toContain('--fallback-model');
    expect(srInv.args).toContain('--ids');

    const mcpInv = buildSimpleSuiteInvocation({
      suiteName: 'connectors-mcp',
      model: 'doubao/m1',
      split: 'dev',
      tmpOut: '/tmp/mcp.json',
      baseEnv: {},
    });
    expect(mcpInv.args.join(' ')).toContain('suites/connectors-mcp/runner.ts');
    expect(mcpInv.args).toContain('--split');

    const dcInv = buildSimpleSuiteInvocation({
      suiteName: 'delivery-and-channels',
      model: 'doubao/m1',
      split: 'holdout',
      concurrency: 2,
      tmpOut: '/tmp/dc.json',
      baseEnv: {},
    });
    expect(dcInv.args.join(' ')).toContain('suites/delivery-and-channels/runner.ts');
    expect(dcInv.args).toContain('--concurrency');

    const normalized = normalizeSuiteResults(
      {
        model: 'test-model',
        results: [
          {
            caseId: 'w1',
            split: 'dev',
            dimension: 'd1',
            passed: true,
            outcomeReasons: [],
            trajectoryReasons: [],
            durationMs: 120,
          },
          {
            caseId: 'w2',
            split: 'holdout',
            dimension: 'd1',
            passed: false,
            infraError: true,
            outcomeReasons: ['timeout'],
          },
        ],
      },
      'worker-tools',
      'abc1234',
    );
    expect(normalized.counts.infraError).toBe(1);
    expect(normalized.splits?.dev?.passRate).toBe(1);
    expect(normalized.splits?.holdout?.infraError).toBe(1);
    expect(normalized.cases[0]?.wallMs).toBe(120);
    expect(normalized.cases[1]?.verdict).toBe('INFRA_ERROR');

    const normalizedStrInfra = normalizeSuiteResults(
      {
        model: 'test-model',
        results: [
          {
            caseId: 'se-1',
            split: 'dev',
            dimension: 'scripted-creation-and-dryrun',
            passed: false,
            infraError: 'doubao ACP timed out after 180000ms',
            outcomeReasons: ['INFRA_ERROR: doubao ACP timed out after 180000ms'],
          },
          {
            caseId: 'se-2',
            split: 'holdout',
            dimension: 'safety-and-restraint',
            passed: true,
            outcomeReasons: [],
          },
        ],
      },
      'self-evolution',
      'def5678',
    );
    expect(normalizedStrInfra.cases[0]?.verdict).toBe('INFRA_ERROR');
    expect(normalizedStrInfra.counts.infraError).toBe(1);
    expect(normalizedStrInfra.splits?.dev?.infraError).toBe(1);
    expect(normalizedStrInfra.splits?.holdout?.passRate).toBe(1);

    const usage = helpUsage();
    expect(usage).toContain('--ids');
    expect(usage).toContain('--fallback-model');
    expect(usage).toContain('--suite core');
    expect(usage).toContain('--suite coordinator');
    expect(usage).toContain('reply-drawing');
    expect(usage).toContain('suggest-replies');
    expect(usage).toContain('connectors-mcp');
    expect(usage).toContain('delivery-and-channels');
    expect(usage).toContain('pnpm cairn eval');
  });

  test('runCoreSuites runs active suites, includes worker-tools only when present, and writes JSONs + HTML report', () => {
    const tmp = mkdtempSync('/tmp/cairn-eval-core-test-');
    try {
      const evalRootWithout = join(tmp, 'without-wt');
      mkdirSync(evalRootWithout, { recursive: true });
      const outWithout = join(tmp, 'out-without');
      const htmlPath = join(tmp, 'reports', 'core.html');
      const callsWithout: Array<{ suite: string; fallbackModel?: string; ids?: string[] }> = [];

      const summaryWithout = runCoreSuites({
        evalRoot: evalRootWithout,
        model: 'primary/m1',
        explicitModel: 'primary/m1',
        fallbackModel: 'fallback/m2',
        ids: ['b1', 'b2'],
        outDir: outWithout,
        htmlPath,
        executors: {
          runSimpleSuite: (suiteName, model, _out, opts) => {
            callsWithout.push({ suite: suiteName, fallbackModel: opts?.fallbackModel });
            return {
              schema: 'cairn-eval-run/1',
              generatedAt: '2026-12-25T00:00:00Z',
              gitSha: 'sha111',
              suite: suiteName,
              mode: 'live',
              model: model ?? null,
              counts: { total: 1, pass: 1, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
              cases: [{ id: `${suiteName}-1`, verdict: 'PASS', reasons: [] }],
            };
          },
          runBehaviorSuite: (opts) => {
            callsWithout.push({
              suite: opts.suiteName,
              fallbackModel: opts.fallbackModel,
              ids: opts.ids,
            });
            return {
              schema: 'cairn-eval-run/1',
              generatedAt: '2026-12-25T00:00:00Z',
              gitSha: 'sha111',
              suite: opts.suiteName,
              mode: 'live',
              model: opts.model,
              counts: { total: 1, pass: 1, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
              cases: [{ id: 'b1', verdict: 'PASS', reasons: [] }],
            };
          },
        },
      });

      expect(summaryWithout.schema).toBe('cairn-eval-core/1');
      expect(summaryWithout.suites).toEqual(['memory', 'coordinator']);
      expect(callsWithout).toEqual([
        { suite: 'memory', fallbackModel: 'fallback/m2' },
        { suite: 'coordinator', fallbackModel: 'fallback/m2', ids: ['b1', 'b2'] },
      ]);
      expect(existsSync(summaryWithout.individualReports.memory ?? '')).toBe(true);
      expect(existsSync(summaryWithout.individualReports.coordinator ?? '')).toBe(true);
      expect(existsSync(htmlPath)).toBe(true);
      const html = readFileSync(htmlPath, 'utf8');
      expect(html).toContain('Cairn Core Eval Report');
      expect(html).toContain('记忆系统 (Memory)');
      expect(html).toContain('总管调度 (Coordinator)');

      const evalRootWith = join(tmp, 'with-wt');
      mkdirSync(join(evalRootWith, 'suites/worker-tools'), { recursive: true });
      writeFileSync(join(evalRootWith, 'suites/worker-tools', 'runner.ts'), '// stub\n');
      const outWith = join(tmp, 'out-with');
      const summaryWith = runCoreSuites({
        evalRoot: evalRootWith,
        model: 'primary/m1',
        outDir: outWith,
        executors: {
          runSimpleSuite: (suiteName, model) => ({
            schema: 'cairn-eval-run/1',
            generatedAt: '2026-12-25T00:00:00Z',
            gitSha: 'sha111',
            suite: suiteName,
            mode: 'live',
            model: model ?? null,
            counts: { total: 1, pass: 1, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
            cases: [{ id: `${suiteName}-1`, verdict: 'PASS', reasons: [] }],
          }),
          runBehaviorSuite: (opts) => ({
            schema: 'cairn-eval-run/1',
            generatedAt: '2026-12-25T00:00:00Z',
            gitSha: 'sha111',
            suite: opts.suiteName,
            mode: 'live',
            model: opts.model,
            counts: { total: 1, pass: 1, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
            cases: [{ id: 'b1', verdict: 'PASS', reasons: [] }],
          }),
        },
      });
      expect(summaryWith.suites).toEqual(['memory', 'worker-tools', 'coordinator']);
      expect(existsSync(summaryWith.individualReports['worker-tools'] ?? '')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('compareReports, baseline capture, and renderHtmlReport surface pass@1 and pass^k metrics', () => {
    const multiRepeatBase: EvalRunReport = {
      schema: 'cairn-eval-run/1',
      generatedAt: '2026-12-26T00:00:00Z',
      gitSha: 'base11111',
      suite: 'coordinator',
      mode: 'live',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      counts: { total: 2, pass: 1, fail: 1, infraError: 0, inconclusive: 0, passRate: 0.5 },
      cases: [
        { id: 'c-a', verdict: 'PASS', reasons: [] },
        { id: 'c-b', verdict: 'FAIL', reasons: ['missed'] },
      ],
      meta: { repeats: 3, passAt1: 0.667, passAll: 0.5, flakyCount: 1 },
    };
    const multiRepeatCurr: EvalRunReport = {
      ...multiRepeatBase,
      gitSha: 'curr22222',
      counts: { total: 2, pass: 2, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
      cases: [
        { id: 'c-a', verdict: 'PASS', reasons: [] },
        { id: 'c-b', verdict: 'PASS', reasons: [] },
      ],
      meta: { repeats: 3, passAt1: 0.833, passAll: 0.667, flakyCount: 1 },
    };
    const siblingNoMeta: EvalRunReport = {
      schema: 'cairn-eval-run/1',
      generatedAt: '2026-12-26T00:00:00Z',
      gitSha: 'sib33333',
      suite: 'memory',
      mode: 'live',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      counts: { total: 1, pass: 1, fail: 0, infraError: 0, inconclusive: 0, passRate: 1 },
      cases: [{ id: 'm-a', verdict: 'PASS', reasons: [] }],
    };

    const cmpMulti = compareReports(multiRepeatBase, multiRepeatCurr);
    expect(cmpMulti.baselinePassAt1).toBe(0.667);
    expect(cmpMulti.currentPassAt1).toBe(0.833);
    expect(cmpMulti.passAt1Delta).toBe(0.166);
    expect(cmpMulti.baselinePassAll).toBe(0.5);
    expect(cmpMulti.currentPassAll).toBe(0.667);
    expect(cmpMulti.passAllDelta).toBe(0.167);
    expect(cmpMulti.baselineRepeats).toBe(3);
    expect(cmpMulti.currentRepeats).toBe(3);

    const cmpSibling = compareReports(siblingNoMeta, siblingNoMeta);
    expect('baselinePassAt1' in cmpSibling).toBe(false);
    expect('passAt1Delta' in cmpSibling).toBe(false);
    expect('baselinePassAll' in cmpSibling).toBe(false);
    expect('passAllDelta' in cmpSibling).toBe(false);

    const html = renderHtmlReport({
      title: 'Multi-Repeat Baseline',
      runs: [multiRepeatCurr, siblingNoMeta],
      comparisons: [cmpMulti, cmpSibling],
    });
    expect(html).toContain('pass@1 83.3%');
    expect(html).toContain('pass^3 66.7%');
    expect(html).toContain('pass@1 66.7%');
    expect(html).toContain('pass^3 50.0%');

    const tmp = mkdtempSync('/tmp/cairn-eval-baseline-meta-');
    try {
      const runFile = join(tmp, 'run.json');
      const outFile = join(tmp, 'capture-out.json');
      writeFileSync(runFile, JSON.stringify(multiRepeatCurr));
      const origDir = process.env.CAIRN_EVAL_BASELINES_DIR;
      process.env.CAIRN_EVAL_BASELINES_DIR = tmp;
      try {
        expect(
          main(['baseline', 'capture', '--run', runFile, '--name', 'coord-r3', '--out', outFile]),
        ).toBe(0);
      } finally {
        if (origDir === undefined) delete process.env.CAIRN_EVAL_BASELINES_DIR;
        else process.env.CAIRN_EVAL_BASELINES_DIR = origDir;
      }
      const captureOut = JSON.parse(readFileSync(outFile, 'utf8')) as {
        ok: boolean;
        meta?: Record<string, unknown>;
      };
      expect(captureOut.ok).toBe(true);
      expect(captureOut.meta).toEqual({
        repeats: 3,
        passAt1: 0.833,
        passAll: 0.667,
        flakyCount: 1,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('readRunnerOutputOrThrow preserves output on exit 1 capability FAIL and fails closed otherwise', () => {
    const tmp = mkdtempSync('/tmp/cairn-eval-exit-code-');
    try {
      const outPath = join(tmp, 'runner.json');
      const payload = { model: 'test/m1', results: [{ caseId: 'c1', passed: false }] };
      writeFileSync(outPath, JSON.stringify(payload));
      expect(readRunnerOutputOrThrow('connectors-mcp', 0, null, outPath)).toEqual(payload);
      expect(readRunnerOutputOrThrow('connectors-mcp', 1, null, outPath)).toEqual(payload);
      expect(() => readRunnerOutputOrThrow('connectors-mcp', 2, null, outPath)).toThrow(/status 2/);
      expect(() => readRunnerOutputOrThrow('connectors-mcp', 1, 'SIGTERM', outPath)).toThrow(
        /signal SIGTERM/,
      );
      expect(() =>
        readRunnerOutputOrThrow('connectors-mcp', 1, null, join(tmp, 'missing.json')),
      ).toThrow(/status 1/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('cairn eval evidence emits HEAD-SHA-bound artifact and rejects mismatched HEAD or mock models', () => {
    const tmp = mkdtempSync('/tmp/cairn-eval-evidence-');
    try {
      const beforeSha = 'a'.repeat(40);
      const afterSha = 'b'.repeat(40);
      const makeReport = (gitSha: string, model: string, passFlags: boolean[]): EvalRunReport => ({
        schema: 'cairn-eval-run/1',
        generatedAt: '2026-12-29T00:00:00.000Z',
        gitSha,
        suite: 'coordinator',
        mode: 'live',
        model,
        counts: {
          total: 1,
          pass: passFlags.every(Boolean) ? 1 : 0,
          fail: passFlags.every(Boolean) ? 0 : 1,
          infraError: 0,
          inconclusive: 0,
          passRate: passFlags.every(Boolean) ? 1 : 0,
        },
        cases: [
          {
            id: 'reflect-neg-healthy-silent',
            verdict: passFlags.every(Boolean) ? 'PASS' : 'FAIL',
            reasons: [],
            trials: passFlags.map((passed, repeatIndex) => ({
              repeatIndex,
              passed,
              failures: passed ? [] : ['failed'],
              ownerInterruptions: 0,
              toolCalls: [],
              replyTexts: [],
            })),
          },
        ],
      });

      const beforeReport = makeReport(beforeSha, 'doubao/person-deepseek-v4-1-flash-261017', [
        true,
        false,
        true,
      ]);
      const afterReport = makeReport(afterSha, 'doubao/person-deepseek-v4-1-flash-261017', [
        true,
        true,
        true,
      ]);
      expect(extractEvidenceSamples(beforeReport)).toEqual([
        { repeatIndex: 0, passed: true },
        { repeatIndex: 1, passed: false },
        { repeatIndex: 2, passed: true },
      ]);
      const built = buildEvidenceFromReports(beforeReport, afterReport, {
        generatedAt: '2026-12-29T00:00:00.000Z',
      });
      expect(built.schema).toBe('cairn-eval-evidence/1');
      expect(built.before.passed).toBe(2);
      expect(built.after.passed).toBe(3);

      const beforePath = join(tmp, 'before.json');
      const afterPath = join(tmp, 'after.json');
      const outPath = join(tmp, 'evidence.json');
      const cmpOutPath = join(tmp, 'compare.json');
      const cmpEvidencePath = join(tmp, 'compare-evidence.json');
      writeFileSync(beforePath, JSON.stringify(beforeReport));
      writeFileSync(afterPath, JSON.stringify(afterReport));

      expect(
        main([
          'evidence',
          '--before',
          beforePath,
          '--after',
          afterPath,
          '--expected-head',
          afterSha,
          '--out',
          outPath,
        ]),
      ).toBe(0);
      const written = JSON.parse(readFileSync(outPath, 'utf8')) as {
        schema: string;
        repeats: number;
        after: { gitSha: string; passed: number };
      };
      expect(written.schema).toBe('cairn-eval-evidence/1');
      expect(written.repeats).toBe(3);
      expect(written.after.gitSha).toBe(afterSha);
      expect(written.after.passed).toBe(3);

      expect(
        main([
          'evidence',
          '--before',
          beforePath,
          '--after',
          afterPath,
          '--expected-head',
          'c'.repeat(40),
          '--out',
          outPath,
        ]),
      ).toBe(1);

      const mockAfterPath = join(tmp, 'mock-after.json');
      writeFileSync(
        mockAfterPath,
        JSON.stringify(makeReport(afterSha, 'mock/fake-model', [true, true, true])),
      );
      expect(
        main([
          'evidence',
          '--before',
          beforePath,
          '--after',
          mockAfterPath,
          '--expected-head',
          afterSha,
          '--out',
          outPath,
        ]),
      ).toBe(1);

      expect(
        main([
          'compare',
          '--baseline',
          beforePath,
          '--run',
          afterPath,
          '--out',
          cmpOutPath,
          '--evidence-out',
          cmpEvidencePath,
        ]),
      ).toBe(0);
      const fromCompare = JSON.parse(readFileSync(cmpEvidencePath, 'utf8')) as { schema: string };
      expect(fromCompare.schema).toBe('cairn-eval-evidence/1');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
