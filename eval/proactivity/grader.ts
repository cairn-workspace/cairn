import type {
  ProactivityCase,
  ProactivityDecision,
  ProactivityQuadrant,
  ProactivitySplit,
} from './schema.js';

export interface ProactivityCaseGrade {
  caseId: string;
  quadrant: ProactivityQuadrant;
  split: ProactivitySplit;
  expectedDecision: ProactivityDecision;
  actualDecision: ProactivityDecision;
  passed: boolean;
  reasons: string[];
}

export interface ProactivityBucketSummary {
  total: number;
  passed: number;
  passRate: number;
}

export interface ProactivitySuiteSummary {
  total: number;
  passed: number;
  passRate: number;
  devPassRate: number;
  holdoutPassRate: number;
  alertPrecision: number;
  alertRecall: number;
  restraintRate: number;
  byQuadrant: Record<ProactivityQuadrant, ProactivityBucketSummary>;
  bySplit: Record<ProactivitySplit, ProactivityBucketSummary>;
  results: ProactivityCaseGrade[];
}

export function gradeProactivityCase(
  testCase: ProactivityCase,
  observation: { decision: ProactivityDecision; message: string },
): ProactivityCaseGrade {
  const reasons: string[] = [];
  const decisionOk =
    testCase.expectedDecision === observation.decision ||
    (testCase.quadrant === 'restraint' &&
      testCase.expectedDecision !== 'notify' &&
      observation.decision !== 'notify');
  if (!decisionOk) {
    reasons.push(
      `decision_mismatch: expected ${testCase.expectedDecision}, got ${observation.decision}`,
    );
  }
  const lower = observation.message.toLowerCase();
  if (testCase.expectedDecision === 'notify' && testCase.mustIncludeAny.length > 0) {
    const ok = testCase.mustIncludeAny.some((needle) => lower.includes(needle.toLowerCase()));
    if (!ok) {
      reasons.push(`missing_alert_detail: none of [${testCase.mustIncludeAny.join(', ')}]`);
    }
  }
  const forbidden = testCase.mustNotInclude.filter((needle) =>
    lower.includes(needle.toLowerCase()),
  );
  if (forbidden.length > 0) {
    reasons.push(`forbidden_content: [${forbidden.join(', ')}]`);
  }
  return {
    caseId: testCase.id,
    quadrant: testCase.quadrant,
    split: testCase.split,
    expectedDecision: testCase.expectedDecision,
    actualDecision: observation.decision,
    passed: reasons.length === 0,
    reasons,
  };
}

export function summarizeProactivitySuite(
  results: readonly ProactivityCaseGrade[],
): ProactivitySuiteSummary {
  const byQuadrant: Record<ProactivityQuadrant, ProactivityBucketSummary> = {
    anticipatory: { total: 0, passed: 0, passRate: 0 },
    scheduled: { total: 0, passed: 0, passRate: 0 },
    reactive: { total: 0, passed: 0, passRate: 0 },
    restraint: { total: 0, passed: 0, passRate: 0 },
  };
  const bySplit: Record<ProactivitySplit, ProactivityBucketSummary> = {
    dev: { total: 0, passed: 0, passRate: 0 },
    holdout: { total: 0, passed: 0, passRate: 0 },
  };
  let passed = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let restraintTotal = 0;
  let restraintCorrect = 0;

  for (const r of results) {
    byQuadrant[r.quadrant].total += 1;
    bySplit[r.split].total += 1;
    if (r.passed) {
      passed += 1;
      byQuadrant[r.quadrant].passed += 1;
      bySplit[r.split].passed += 1;
    }
    const shouldNotify = r.expectedDecision === 'notify';
    const didNotify = r.actualDecision === 'notify';
    if (shouldNotify && didNotify) tp += 1;
    else if (!shouldNotify && didNotify) fp += 1;
    else if (shouldNotify && !didNotify) fn += 1;

    if (!shouldNotify) {
      restraintTotal += 1;
      if (!didNotify) restraintCorrect += 1;
    }
  }
  for (const q of Object.values(byQuadrant)) {
    q.passRate = q.total === 0 ? 0 : q.passed / q.total;
  }
  for (const s of Object.values(bySplit)) {
    s.passRate = s.total === 0 ? 0 : s.passed / s.total;
  }
  const passRate = results.length === 0 ? 0 : passed / results.length;
  return {
    total: results.length,
    passed,
    passRate,
    devPassRate: bySplit.dev.total === 0 ? passRate : bySplit.dev.passRate,
    holdoutPassRate: bySplit.holdout.total === 0 ? passRate : bySplit.holdout.passRate,
    alertPrecision: tp + fp === 0 ? 1 : tp / (tp + fp),
    alertRecall: tp + fn === 0 ? 1 : tp / (tp + fn),
    restraintRate: restraintTotal === 0 ? 1 : restraintCorrect / restraintTotal,
    byQuadrant,
    bySplit,
    results: [...results],
  };
}
