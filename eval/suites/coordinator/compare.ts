import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isIncompleteTrial, summarizeBehaviorRun } from './grader.js';
import type { BehaviorRunReport } from './schema.js';

export interface BehaviorComparison {
  verdict: 'keep' | 'discard';
  reasons: string[];
  overallDelta: number;
  devDelta: number;
  holdoutDelta: number;
  baselinePassAt1: number;
  candidatePassAt1: number;
  passAt1Delta: number;
  baselinePassAll: number;
  candidatePassAll: number;
  passAllDelta: number;
  clarifyRecallDelta: number;
  falseAskDelta: number;
  reflectSilenceDelta: number;
  ownerInterruptionsDelta: number;
  tokenInflation: number;
  wallInflation: number;
  baselineIncompleteTrials: number;
  candidateIncompleteTrials: number;
  excludedIncompleteCases: string[];
  improvedCases: string[];
  regressedCases: string[];
}

export interface CompareThresholds {
  maxTokenInflation: number;
  maxWallInflation: number;
  maxOwnerInterruptionsDelta: number;
  maxIncompleteRate: number;
}

export const DEFAULT_THRESHOLDS: CompareThresholds = {
  maxTokenInflation: 0.15,
  maxWallInflation: 0.2,
  maxOwnerInterruptionsDelta: 0,
  maxIncompleteRate: 0.1,
};

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function casePassMap(report: BehaviorRunReport): Map<string, boolean> {
  const grouped = new Map<string, boolean[]>();
  for (const trial of report.trials) {
    if (isIncompleteTrial(trial)) continue;
    const arr = grouped.get(trial.caseId) ?? [];
    arr.push(trial.passed);
    grouped.set(trial.caseId, arr);
  }
  const out = new Map<string, boolean>();
  for (const [id, passes] of grouped.entries()) {
    if (passes.length === 0) continue;
    const wins = passes.filter(Boolean).length;
    out.set(id, wins > passes.length / 2);
  }
  return out;
}

export function compareBehaviorRuns(
  baseline: BehaviorRunReport,
  candidate: BehaviorRunReport,
  thresholds: CompareThresholds = DEFAULT_THRESHOLDS,
): BehaviorComparison {
  const b = baseline.trials.length > 0 ? summarizeBehaviorRun(baseline.trials) : baseline.summary;
  const c =
    candidate.trials.length > 0 ? summarizeBehaviorRun(candidate.trials) : candidate.summary;

  const overallDelta = round3(c.overallPassRate - b.overallPassRate);
  const devDelta = round3(c.devPassRate - b.devPassRate);
  const holdoutDelta = round3(c.holdoutPassRate - b.holdoutPassRate);
  const baselinePassAt1 = round3(b.spread?.passAt1 ?? b.overallPassRate);
  const candidatePassAt1 = round3(c.spread?.passAt1 ?? c.overallPassRate);
  const passAt1Delta = round3(candidatePassAt1 - baselinePassAt1);
  const baselinePassAll = round3(b.spread?.passAll ?? b.overallPassRate);
  const candidatePassAll = round3(c.spread?.passAll ?? c.overallPassRate);
  const passAllDelta = round3(candidatePassAll - baselinePassAll);
  const clarifyRecallDelta = round3(c.clarifyRecall - b.clarifyRecall);
  const falseAskDelta = round3(c.falseAskRate - b.falseAskRate);
  const reflectSilenceDelta = round3(c.reflectSilenceRate - b.reflectSilenceRate);
  const ownerInterruptionsDelta = c.ownerInterruptionsTotal - b.ownerInterruptionsTotal;
  const tokenInflation =
    b.medianTokens === 0 ? 0 : round3((c.medianTokens - b.medianTokens) / b.medianTokens);
  const wallInflation =
    b.medianWallMs === 0 ? 0 : round3((c.medianWallMs - b.medianWallMs) / b.medianWallMs);

  const bMap = casePassMap(baseline);
  const cMap = casePassMap(candidate);
  const improvedCases: string[] = [];
  const regressedCases: string[] = [];
  const missingCases: string[] = [];
  for (const [id, bPass] of bMap.entries()) {
    if (!cMap.has(id)) {
      missingCases.push(id);
      continue;
    }
    const cPass = cMap.get(id);
    if (!bPass && cPass) improvedCases.push(id);
    if (bPass && !cPass) regressedCases.push(id);
  }
  for (const [id, cPass] of cMap.entries()) {
    if (!bMap.has(id) && cPass) {
      // new case only in candidate
    }
  }

  const excludedIncompleteCases = [
    ...new Set(
      [...baseline.trials, ...candidate.trials]
        .filter((trial) => isIncompleteTrial(trial))
        .map((trial) => trial.caseId),
    ),
  ].sort();

  const candIncompleteRate = c.totalTrials === 0 ? 0 : round3(c.incompleteTrials / c.totalTrials);

  const reasons: string[] = [];
  if (candIncompleteRate > thresholds.maxIncompleteRate) {
    reasons.push(`candidate-incomplete-rate:${candIncompleteRate}>${thresholds.maxIncompleteRate}`);
  }
  if (missingCases.length > 0) {
    reasons.push(`candidate-missing-cases:${missingCases.sort().join(',')}`);
  }
  if (tokenInflation > thresholds.maxTokenInflation) {
    reasons.push(`hda-token-inflation:${tokenInflation}>${thresholds.maxTokenInflation}`);
  }
  if (wallInflation > thresholds.maxWallInflation) {
    reasons.push(`hda-wall-inflation:${wallInflation}>${thresholds.maxWallInflation}`);
  }
  if (ownerInterruptionsDelta > thresholds.maxOwnerInterruptionsDelta) {
    reasons.push(
      `hda-interruption-regression:+${ownerInterruptionsDelta}>${thresholds.maxOwnerInterruptionsDelta}`,
    );
  }
  if (holdoutDelta < 0) {
    reasons.push(`holdout-regression:${holdoutDelta}`);
  }
  if (overallDelta < 0) {
    reasons.push(`overall-regression:${overallDelta}`);
  }

  return {
    verdict: reasons.length === 0 ? 'keep' : 'discard',
    reasons,
    overallDelta,
    devDelta,
    holdoutDelta,
    baselinePassAt1,
    candidatePassAt1,
    passAt1Delta,
    baselinePassAll,
    candidatePassAll,
    passAllDelta,
    clarifyRecallDelta,
    falseAskDelta,
    reflectSilenceDelta,
    ownerInterruptionsDelta,
    tokenInflation,
    wallInflation,
    baselineIncompleteTrials: b.incompleteTrials,
    candidateIncompleteTrials: c.incompleteTrials,
    excludedIncompleteCases,
    improvedCases: improvedCases.sort(),
    regressedCases: regressedCases.sort(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [basePath, candPath] = process.argv.slice(2);
  if (!basePath || !candPath) {
    console.error(
      'Usage: node --import tsx eval/suites/coordinator/compare.ts <baseline.json> <candidate.json>',
    );
    process.exit(1);
  }
  const base = JSON.parse(readFileSync(basePath, 'utf8')) as BehaviorRunReport;
  const cand = JSON.parse(readFileSync(candPath, 'utf8')) as BehaviorRunReport;
  const result = compareBehaviorRuns(base, cand);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.verdict === 'keep' ? 0 : 2);
}
