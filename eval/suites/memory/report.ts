import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { renderHtmlReport } from '../../cli/html-report.js';
import type { EvalRunReport, SplitSummary } from '../../cli/index.js';
import type { MemoryCaseGrade, MemorySuiteSummary } from './grader.js';

function gitShortSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function toSplitSummary(items: readonly MemoryCaseGrade[]): SplitSummary {
  let pass = 0;
  let fail = 0;
  let infraError = 0;
  for (const item of items) {
    if (item.verdict === 'INFRA_ERROR') infraError += 1;
    else if (item.passed) pass += 1;
    else fail += 1;
  }
  const completed = pass + fail;
  return {
    total: items.length,
    pass,
    fail,
    infraError,
    inconclusive: 0,
    passRate: completed > 0 ? pass / completed : 0,
  };
}

export function buildMemoryHtmlReport(options: {
  title: string;
  suiteLabel: string;
  model: string;
  mode: string;
  summary: MemorySuiteSummary;
}): string {
  const results = options.summary.results;
  const counts = toSplitSummary(results);
  const splits: Record<string, SplitSummary> = {};
  for (const sp of ['dev', 'holdout'] as const) {
    const bucket = results.filter((item) => item.split === sp);
    if (bucket.length > 0) splits[sp] = toSplitSummary(bucket);
  }
  const report: EvalRunReport = {
    schema: 'cairn-eval-run/1',
    suite: options.suiteLabel,
    mode: options.mode === 'retrieval-only' ? 'deterministic' : 'live',
    gitSha: gitShortSha(),
    model: options.model,
    generatedAt: new Date().toISOString(),
    counts,
    splits,
    cases: results.map((item) => ({
      id: item.caseId,
      split: item.split,
      category: `${item.dimension} [${item.mode ?? options.mode}]`,
      verdict: item.verdict ?? (item.passed ? 'PASS' : 'FAIL'),
      reasons: item.reasons,
      ...(item.wallMs !== undefined ? { wallMs: item.wallMs } : {}),
    })),
  };
  return renderHtmlReport({
    title: options.title,
    runs: [report],
  });
}

export function writeTextWithParents(outPath: string, content: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content, 'utf8');
}
