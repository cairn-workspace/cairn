import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { renderHtmlReport } from './html-report.js';
import {
  buildAuditReport,
  buildBehaviorInvocation,
  buildSimpleSuiteInvocation,
  compareReports,
  type EvalRunReport,
  helpUsage,
  listSuites,
  main,
  normalizeBehaviorReport,
  parseCsvIds,
  runP0Suite,
} from './index.js';

describe('cairn-eval CLI', () => {
  test('audit and list inspect real eval datasets and dev/holdout splits', () => {
    const audit = buildAuditReport();
    expect(audit.suites.deterministicTests.totalConfigured).toBe(8);
    expect(audit.suites.behavior.count).toBe(108);
    expect(audit.suites.behavior.splits).toEqual({ dev: 65, holdout: 43 });
    expect(audit.suites.behavior.chain).toBe('real-server-coordinator');
    expect(audit.suites.behavior.mode).toBe('live');
    expect(audit.suites.memory.count).toBe(60);
    expect(audit.suites.memory.chain).toBe('real-fts5-plus-real-services');
    expect(audit.suites.memory.mode).toBe('live');
    expect(audit.suites.workerTools.count).toBe(24);
    expect(audit.suites.workerTools.chain).toBe('real-cli-sandbox');
    expect(audit.suites.workerTools.mode).toBe('live');
    expect(audit.suites.proactivity.count).toBe(30);
    expect(audit.suites.proactivity.tier).toBe('legacy-synthetic');
    expect(audit.suites.proactivity.mode).toBe('live-synthetic-prompt');
    expect(audit.suites.proactivity.chain).toBe('synthetic-prompt');
    expect((audit.suites as { htmlGate?: { status: string; checks: number } }).htmlGate).toEqual({
      status: 'Implemented',
      checks: 5,
    });

    const suites = listSuites();
    expect(suites.map((s) => s.name)).toEqual([
      'deterministic',
      'security',
      'smoke',
      'behavior',
      'memory',
      'worker-tools',
      'proactivity',
      'suggest-replies',
    ]);
    const byName = new Map(suites.map((s) => [s.name, s]));
    expect(byName.get('behavior')).toMatchObject({
      mode: 'live',
      chain: 'real-server-coordinator',
      caseCount: 108,
    });
    expect(byName.get('memory')).toMatchObject({
      mode: 'live',
      chain: 'real-fts5-plus-real-services',
      caseCount: 60,
    });
    expect(byName.get('worker-tools')).toMatchObject({
      mode: 'live',
      chain: 'real-cli-sandbox',
      caseCount: 24,
    });
    expect(byName.get('proactivity')).toMatchObject({
      mode: 'live-synthetic-prompt',
      chain: 'synthetic-prompt',
      caseCount: 30,
    });
    expect(audit.suites.suggestReplies.count).toBe(8);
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
    expect(html).toContain('behavior [dev]');
    expect(html).toContain('behavior [holdout]');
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
    expect(report.meta).toMatchObject({ repeats: 3, passAtAnyCount: 1, flakyCount: 1 });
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
        main(['cases', '--suite', 'behavior', '--split', 'dev', '--limit', '3', '--out', casesOut]),
      ).toBe(0);
      const parsedCases = JSON.parse(readFileSync(casesOut, 'utf8')) as {
        returned: number;
        cases: Array<{ suite: string; split: string }>;
      };
      expect(parsedCases.returned).toBe(3);
      expect(parsedCases.cases.every((c) => c.suite === 'behavior' && c.split === 'dev')).toBe(
        true,
      );

      const memOut = join(tmp, 'memory-cases.json');
      expect(main(['cases', '--suite', 'memory', '--out', memOut])).toBe(0);
      const parsedMem = JSON.parse(readFileSync(memOut, 'utf8')) as {
        totalMatched: number;
        returned: number;
        cases: Array<{ suite: string; chain?: string }>;
      };
      expect(parsedMem.totalMatched).toBe(60);
      expect(parsedMem.returned).toBe(60);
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

    const memoryInv = buildSimpleSuiteInvocation({
      suiteName: 'memory',
      model: undefined,
      fallbackModel: 'fallback/m2',
      tmpOut: '/tmp/memory.json',
      baseEnv: {},
    });
    expect(memoryInv.env.CAIRN_EVAL_FALLBACK_MODEL).toBe('fallback/m2');
    expect(memoryInv.env.CAIRN_EVAL_MODEL).toBeUndefined();

    const proactivityInv = buildSimpleSuiteInvocation({
      suiteName: 'proactivity',
      model: 'primary/m1',
      fallbackModel: 'fallback/m2',
      tmpOut: '/tmp/proactivity.json',
      baseEnv: {},
    });
    expect(proactivityInv.env.CAIRN_EVAL_MODEL).toBe('primary/m1');
    expect(proactivityInv.env.CAIRN_EVAL_FALLBACK_MODEL).toBe('fallback/m2');

    const usage = helpUsage();
    expect(usage).toContain('--ids');
    expect(usage).toContain('--fallback-model');
    expect(usage).toContain('--suite p0');
    expect(usage).toContain('cairn eval');
  });

  test('runP0Suite runs active suites, includes worker-tools only when present, and writes JSONs + HTML report', () => {
    const tmp = mkdtempSync('/tmp/cairn-eval-p0-test-');
    try {
      const evalRootWithout = join(tmp, 'without-wt');
      mkdirSync(evalRootWithout, { recursive: true });
      const outWithout = join(tmp, 'out-without');
      const htmlPath = join(tmp, 'reports', 'p0.html');
      const callsWithout: Array<{ suite: string; fallbackModel?: string; ids?: string[] }> = [];

      const summaryWithout = runP0Suite({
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

      expect(summaryWithout.suites).toEqual(['memory', 'proactivity', 'behavior']);
      expect(callsWithout).toEqual([
        { suite: 'memory', fallbackModel: 'fallback/m2' },
        { suite: 'proactivity', fallbackModel: 'fallback/m2' },
        { suite: 'behavior', fallbackModel: 'fallback/m2', ids: ['b1', 'b2'] },
      ]);
      expect(existsSync(summaryWithout.individualReports.memory ?? '')).toBe(true);
      expect(existsSync(summaryWithout.individualReports.proactivity ?? '')).toBe(true);
      expect(existsSync(summaryWithout.individualReports.behavior ?? '')).toBe(true);
      expect(existsSync(htmlPath)).toBe(true);
      expect(readFileSync(htmlPath, 'utf8')).toContain('Cairn P0 Eval Report');

      const evalRootWith = join(tmp, 'with-wt');
      mkdirSync(join(evalRootWith, 'worker-tools'), { recursive: true });
      writeFileSync(join(evalRootWith, 'worker-tools', 'runner.ts'), '// stub\n');
      const outWith = join(tmp, 'out-with');
      const summaryWith = runP0Suite({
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
      expect(summaryWith.suites).toEqual(['memory', 'proactivity', 'worker-tools', 'behavior']);
      expect(existsSync(summaryWith.individualReports['worker-tools'] ?? '')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
