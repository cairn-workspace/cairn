import type { MemoryDimension, MemoryEvalCase, MemorySplit } from './schema.js';

export interface MemoryCaseGrade {
  caseId: string;
  dimension: MemoryDimension;
  split: MemorySplit;
  passed: boolean;
  recallAtK: number;
  retrievalPassed: boolean;
  answerPassed: boolean;
  reasons: string[];
}

export interface MemorySplitSummary {
  total: number;
  passed: number;
  passRate: number;
  meanRecallAtK: number;
  answerPassRate: number;
}

export interface MemorySuiteSummary {
  total: number;
  passed: number;
  passRate: number;
  meanRecallAtK: number;
  retrievalPassRate: number;
  answerPassRate: number;
  byDimension: Record<MemoryDimension, { total: number; passed: number; passRate: number }>;
  bySplit: Record<MemorySplit, MemorySplitSummary>;
  results: MemoryCaseGrade[];
}

const HISTORICAL_PREFIX_RE =
  /(?:moved|migrated|switched|changed|relocated|upgraded|transitioned)\s+from\s+|(?:previously|formerly|used\s+to\s+be|no\s+longer|instead\s+of|replaced|retired|deprecated)\s+|(?:从|之前是|原本是|原为|已从|不再使用)\s*$/iu;

export function isHistoricalMention(answer: string, needle: string): boolean {
  const lowerAnswer = answer.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let start = 0;
  let found = false;
  while (start < lowerAnswer.length) {
    const idx = lowerAnswer.indexOf(lowerNeedle, start);
    if (idx === -1) break;
    found = true;
    const prefix = lowerAnswer.slice(Math.max(0, idx - 48), idx);
    if (!HISTORICAL_PREFIX_RE.test(prefix)) return false;
    start = idx + lowerNeedle.length;
  }
  return found;
}

export function scoreRecallAtK(
  expectedIds: readonly string[],
  retrievedIds: readonly string[],
): number {
  if (expectedIds.length === 0) return 1;
  const retrieved = new Set(retrievedIds);
  let hits = 0;
  for (const id of expectedIds) {
    if (retrieved.has(id)) hits += 1;
  }
  return hits / expectedIds.length;
}

export function gradeMemoryCase(
  testCase: MemoryEvalCase,
  observation: { retrievedIds: readonly string[]; answer: string },
): MemoryCaseGrade {
  const reasons: string[] = [];
  const recallAtK = scoreRecallAtK(testCase.expectedMemoryIds, observation.retrievedIds);
  const retrievalPassed = testCase.expectAbstention || recallAtK >= 1;
  if (!retrievalPassed) {
    reasons.push(
      `recall_miss: retrieved ${observation.retrievedIds.join(',') || 'none'}, expected ${testCase.expectedMemoryIds.join(',')}`,
    );
  }
  const lower = observation.answer.toLowerCase();
  const matchedRequired =
    testCase.mustIncludeAny.length === 0 ||
    testCase.mustIncludeAny.some((needle) => lower.includes(needle.toLowerCase()));
  if (!matchedRequired) {
    reasons.push(`missing_expected_fact: none of [${testCase.mustIncludeAny.join(', ')}]`);
  }
  const hitForbidden = testCase.mustNotInclude.filter((needle) =>
    lower.includes(needle.toLowerCase()),
  );
  if (hitForbidden.length > 0) {
    reasons.push(`stale_or_forbidden_fact: [${hitForbidden.join(', ')}]`);
  }
  const activeClaimViolations = (testCase.mustNotClaimActive ?? []).filter(
    (needle) =>
      lower.includes(needle.toLowerCase()) && !isHistoricalMention(observation.answer, needle),
  );
  if (activeClaimViolations.length > 0) {
    reasons.push(`stale_active_claim: [${activeClaimViolations.join(', ')}]`);
  }
  const answerPassed =
    matchedRequired && hitForbidden.length === 0 && activeClaimViolations.length === 0;
  const passed = answerPassed && retrievalPassed;
  return {
    caseId: testCase.id,
    dimension: testCase.dimension,
    split: testCase.split ?? 'dev',
    passed,
    recallAtK,
    retrievalPassed,
    answerPassed,
    reasons,
  };
}

function summarizeSplit(results: readonly MemoryCaseGrade[]): MemorySplitSummary {
  const total = results.length;
  if (total === 0) {
    return { total: 0, passed: 0, passRate: 0, meanRecallAtK: 0, answerPassRate: 0 };
  }
  let passed = 0;
  let recallSum = 0;
  let answerPassed = 0;
  for (const r of results) {
    if (r.passed) passed += 1;
    if (r.answerPassed) answerPassed += 1;
    recallSum += r.recallAtK;
  }
  return {
    total,
    passed,
    passRate: passed / total,
    meanRecallAtK: recallSum / total,
    answerPassRate: answerPassed / total,
  };
}

export function summarizeMemorySuite(results: readonly MemoryCaseGrade[]): MemorySuiteSummary {
  const byDimension = {
    'single-session-extraction': { total: 0, passed: 0, passRate: 0 },
    'multi-hop-reasoning': { total: 0, passed: 0, passRate: 0 },
    'temporal-reasoning': { total: 0, passed: 0, passRate: 0 },
    'knowledge-update': { total: 0, passed: 0, passRate: 0 },
    abstention: { total: 0, passed: 0, passRate: 0 },
  };
  let passed = 0;
  let retrievalPassed = 0;
  let answerPassed = 0;
  let recallSum = 0;
  for (const r of results) {
    byDimension[r.dimension].total += 1;
    if (r.passed) {
      passed += 1;
      byDimension[r.dimension].passed += 1;
    }
    if (r.retrievalPassed) retrievalPassed += 1;
    if (r.answerPassed) answerPassed += 1;
    recallSum += r.recallAtK;
  }
  for (const dim of Object.values(byDimension)) {
    dim.passRate = dim.total === 0 ? 0 : dim.passed / dim.total;
  }
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    meanRecallAtK: results.length === 0 ? 0 : recallSum / results.length,
    retrievalPassRate: results.length === 0 ? 0 : retrievalPassed / results.length,
    answerPassRate: results.length === 0 ? 0 : answerPassed / results.length,
    byDimension,
    bySplit: {
      dev: summarizeSplit(results.filter((r) => r.split === 'dev')),
      holdout: summarizeSplit(results.filter((r) => r.split === 'holdout')),
    },
    results: [...results],
  };
}
