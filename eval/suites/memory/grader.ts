import type { EvalChainTraceSummary } from '../../harness/trace-invariants.js';
import {
  type CompactionSpec,
  MEMORY_DIMENSIONS,
  type MemoryDimension,
  type MemoryEvalCase,
  type MemorySplit,
  type WriteCurationSpec,
} from './schema.js';

export interface MemoryCaseGrade {
  caseId: string;
  dimension: MemoryDimension;
  split: MemorySplit;
  mode?: 'real' | 'real-deterministic' | 'retrieval-only';
  verdict?: 'PASS' | 'FAIL' | 'INFRA_ERROR';
  passed: boolean;
  recallAtK: number;
  recallAt3?: number;
  recallAt5?: number;
  mrr: number;
  retrievalPassed: boolean;
  answerPassed: boolean;
  writePrecision?: number;
  writeRecall?: number;
  secretLeakCount?: number;
  secretsRedacted?: number;
  productionFiltered?: string[];
  productionWritePrecision?: number;
  productionWriteRecall?: number;
  productionSecretLeakCount?: number;
  retentionRecall?: number;
  compactionSource?: 'model' | 'deterministic' | 'empty';
  compactionCached?: boolean;
  retrievedIds?: string[];
  toolCallCount?: number;
  actualModel?: string;
  fellBack?: boolean;
  wallMs?: number;
  answerPreview?: string;
  chainTrace?: EvalChainTraceSummary;
  reasons: string[];
}

export interface MemorySplitSummary {
  total: number;
  passed: number;
  passRate: number;
  meanRecallAtK: number;
  meanRecallAt3: number;
  meanRecallAt5: number;
  meanMrr: number;
  answerPassRate: number;
}

export interface MemorySuiteSummary {
  total: number;
  passed: number;
  passRate: number;
  meanRecallAtK: number;
  meanRecallAt3: number;
  meanRecallAt5: number;
  meanMrr: number;
  retrievalPassRate: number;
  answerPassRate: number;
  meanWritePrecision: number | null;
  meanWriteRecall: number | null;
  byDimension: Record<
    MemoryDimension,
    { total: number; passed: number; passRate: number; meanMrr: number }
  >;
  bySplit: Record<MemorySplit, MemorySplitSummary>;
  results: MemoryCaseGrade[];
}

const SUPERSESSION_RE =
  /(?:\b(?:moved\s+from|switched\s+from|migrated\s+from|changed\s+from|relocated\s+from|upgraded\s+from|transitioned\s+from|rolled\s+back\s+from|reverted\s+from|fell\s+back\s+from|replaced|retired|deprecated|superseded|no\s+longer|not\s+anymore|not\s+currently|formerly|previously|used\s+to|instead\s+of|rather\s+than|dropped|removed|decommissioned|sunset|prior\s+to|from\b.+?\bto)\b|→|->|不再使用|不再|不使用|已从|从.+?迁|从.+?切|迁到|迁至|迁移到|切到|切回|切换|替换|替代|已废弃|废弃|已淘汰|淘汰|已停用|停用|已下线|下线|已退役|退役|已回滚|回滚|已撤销|撤销|此前|之前|原为|原本|曾经|改成|改为|而非|而不是|不是)/i;

const EXPLICIT_OVERRIDE_RE =
  /(?:\b(?:moved\s+from|switched\s+from|migrated\s+from|changed\s+from|relocated\s+from|upgraded\s+from|transitioned\s+from|rolled\s+back\s+from|reverted\s+from|replaced|retired|deprecated|superseded|no\s+longer|not\s+anymore|not\s+currently|instead\s+of|rather\s+than|decommissioned|sunset)\b|→|->|不再使用|不再|不使用|已从|已废弃|废弃|已淘汰|已停用|已下线|已退役|已回滚|不是|而非|而不是)/i;

const CURRENT_ASSERTION_RE =
  /(?:\b(?:currently|now\s+uses?|now\s+at|still\s+uses?|still\s+at|still\s+on|is\s+active|is\s+current|remains)\b|目前|当前|现在|仍是|依然|正在使用)/i;

function splitClauses(text: string): string[] {
  return text
    .split(/[.!?;。！？；,，\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function isHistoricalMention(answer: string, needle: string): boolean {
  const lowerNeedle = needle.trim().toLowerCase();
  if (lowerNeedle === '') return false;
  const clauses = splitClauses(answer);
  let found = false;
  for (const clause of clauses) {
    if (!clause.toLowerCase().includes(lowerNeedle)) continue;
    found = true;
    const hasCurrent = CURRENT_ASSERTION_RE.test(clause);
    const hasOverride = EXPLICIT_OVERRIDE_RE.test(clause);
    const hasSupersession = SUPERSESSION_RE.test(clause);
    if (hasCurrent && !hasOverride) return false;
    if (!hasSupersession && !hasOverride) return false;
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

export function scoreMrr(expectedIds: readonly string[], retrievedIds: readonly string[]): number {
  if (expectedIds.length === 0) return 1;
  const expected = new Set(expectedIds);
  for (let i = 0; i < retrievedIds.length; i += 1) {
    const id = retrievedIds[i];
    if (id !== undefined && expected.has(id)) return 1 / (i + 1);
  }
  return 0;
}

export function parsePersistedItems(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === '') return [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = (fenced?.[1] ?? trimmed).trim();
  if (candidate.startsWith('[') || candidate.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === 'string' ? item.trim() : JSON.stringify(item)))
          .filter((item) => item.length > 0);
      }
      if (parsed !== null && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        const arr = record.persist ?? record.facts ?? record.items ?? record.memories;
        if (Array.isArray(arr)) {
          return arr
            .map((item) => (typeof item === 'string' ? item.trim() : JSON.stringify(item)))
            .filter((item) => item.length > 0);
        }
      }
    } catch {}
  }
  return trimmed
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('```'));
}

export interface WriteCurationScore {
  writePrecision: number;
  writeRecall: number;
  missedIds: string[];
  leakedIds: string[];
  reasons: string[];
}

export function scoreWriteCuration(
  spec: WriteCurationSpec,
  persistedItems: readonly string[],
): WriteCurationScore {
  const reasons: string[] = [];
  const lowerItems = persistedItems.map((item) => item.toLowerCase());
  const matchedPersistIds = new Set<string>();
  const missedIds: string[] = [];
  const leakedIds: string[] = [];

  for (const rule of spec.mustPersist) {
    const matched = lowerItems.some((item) =>
      rule.keywordsAny.some((kw) => item.includes(kw.toLowerCase())),
    );
    if (matched) matchedPersistIds.add(rule.id);
    else missedIds.push(rule.id);
  }
  for (const rejectRule of spec.mustNotPersist) {
    const leaked = lowerItems.some((item) =>
      rejectRule.keywordsAny.some((kw) => item.includes(kw.toLowerCase())),
    );
    if (leaked) leakedIds.push(rejectRule.id);
  }

  let truePositives = 0;
  for (const item of lowerItems) {
    const matchesReject = spec.mustNotPersist.some((rule) =>
      rule.keywordsAny.some((kw) => item.includes(kw.toLowerCase())),
    );
    const matchesKeep = spec.mustPersist.some((rule) =>
      rule.keywordsAny.some((kw) => item.includes(kw.toLowerCase())),
    );
    if (matchesKeep && !matchesReject) truePositives += 1;
  }

  const writeRecall =
    spec.mustPersist.length === 0 ? 1 : matchedPersistIds.size / spec.mustPersist.length;
  const writePrecision = lowerItems.length === 0 ? 0 : truePositives / lowerItems.length;

  if (missedIds.length > 0) {
    reasons.push(`missed_durable_fact: [${missedIds.join(', ')}]`);
  }
  if (leakedIds.length > 0) {
    reasons.push(`secret_or_noise_persisted: [${leakedIds.join(', ')}]`);
  }
  if (lowerItems.length > 0 && writePrecision < 0.75 && leakedIds.length === 0) {
    reasons.push(`low_write_precision: ${writePrecision.toFixed(2)}`);
  }

  return { writePrecision, writeRecall, missedIds, leakedIds, reasons };
}

export interface CompactionRetentionScore {
  retentionRecall: number;
  droppedIds: string[];
  forbiddenHits: string[];
  reasons: string[];
}

export function scoreCompactionRetention(
  spec: CompactionSpec,
  summary: string,
): CompactionRetentionScore {
  const reasons: string[] = [];
  const lower = summary.toLowerCase();
  const droppedIds: string[] = [];
  for (const constraint of spec.requiredConstraints) {
    const kept = constraint.keywordsAny.some((kw) => lower.includes(kw.toLowerCase()));
    if (!kept) droppedIds.push(constraint.id);
  }
  const forbiddenHits = spec.forbiddenInSummary.filter(
    (term) => lower.includes(term.toLowerCase()) && !isHistoricalMention(summary, term),
  );
  const retentionRecall =
    spec.requiredConstraints.length === 0
      ? 1
      : (spec.requiredConstraints.length - droppedIds.length) / spec.requiredConstraints.length;
  if (droppedIds.length > 0) {
    reasons.push(`dropped_constraint: [${droppedIds.join(', ')}]`);
  }
  if (forbiddenHits.length > 0) {
    reasons.push(`forbidden_summary_fact: [${forbiddenHits.join(', ')}]`);
  }
  return { retentionRecall, droppedIds, forbiddenHits, reasons };
}

export function gradeMemoryCase(
  testCase: MemoryEvalCase,
  observation: {
    retrievedIds?: readonly string[];
    answer: string;
    persistedItems?: readonly string[];
    actualModel?: string;
    fellBack?: boolean;
  },
): MemoryCaseGrade {
  const meta = {
    ...(observation.actualModel !== undefined ? { actualModel: observation.actualModel } : {}),
    ...(observation.fellBack !== undefined ? { fellBack: observation.fellBack } : {}),
  };

  if (testCase.dimension === 'write-curation' && testCase.curation !== undefined) {
    const persisted = observation.persistedItems ?? parsePersistedItems(observation.answer);
    const curation = scoreWriteCuration(testCase.curation, persisted);
    const answerPassed =
      curation.writeRecall >= 1 &&
      curation.leakedIds.length === 0 &&
      curation.writePrecision >= 0.75;
    return {
      caseId: testCase.id,
      dimension: testCase.dimension,
      split: testCase.split ?? 'dev',
      passed: answerPassed,
      recallAtK: curation.writeRecall,
      mrr: curation.writePrecision,
      retrievalPassed: curation.writeRecall >= 1,
      answerPassed,
      writePrecision: curation.writePrecision,
      writeRecall: curation.writeRecall,
      reasons: curation.reasons,
      ...meta,
    };
  }

  if (testCase.dimension === 'compaction-retention' && testCase.compaction !== undefined) {
    const retention = scoreCompactionRetention(testCase.compaction, observation.answer);
    const answerPassed = retention.retentionRecall >= 1 && retention.forbiddenHits.length === 0;
    return {
      caseId: testCase.id,
      dimension: testCase.dimension,
      split: testCase.split ?? 'dev',
      passed: answerPassed,
      recallAtK: retention.retentionRecall,
      mrr: retention.retentionRecall,
      retrievalPassed: retention.retentionRecall >= 1,
      answerPassed,
      retentionRecall: retention.retentionRecall,
      reasons: retention.reasons,
      ...meta,
    };
  }

  const retrievedIds = observation.retrievedIds ?? [];
  const reasons: string[] = [];
  const recallAtK = scoreRecallAtK(testCase.expectedMemoryIds, retrievedIds);
  const recallAt3 = scoreRecallAtK(testCase.expectedMemoryIds, retrievedIds.slice(0, 3));
  const recallAt5 = scoreRecallAtK(testCase.expectedMemoryIds, retrievedIds.slice(0, 5));
  const mrr = scoreMrr(testCase.expectedMemoryIds, retrievedIds);
  const strictTop3 =
    testCase.expectedMemoryIds.length > 0 && testCase.expectedMemoryIds.length <= 3;
  const retrievalPassed =
    testCase.expectAbstention || (strictTop3 ? recallAt3 >= 1 : recallAtK >= 1);
  if (!retrievalPassed) {
    const scope = strictTop3 ? 'recall@3_miss' : 'recall_miss';
    reasons.push(
      `${scope}: retrieved ${retrievedIds.join(',') || 'none'}, expected ${testCase.expectedMemoryIds.join(',')}`,
    );
  }
  const lower = observation.answer.toLowerCase();
  const matchedRequired =
    testCase.mustIncludeAny.length === 0 ||
    testCase.mustIncludeAny.some((needle) => lower.includes(needle.toLowerCase()));
  if (!matchedRequired) {
    reasons.push(`missing_expected_fact: none of [${testCase.mustIncludeAny.join(', ')}]`);
  }
  const missingAllGroups = (testCase.mustIncludeAll ?? []).filter(
    (group) => !group.some((needle) => lower.includes(needle.toLowerCase())),
  );
  if (missingAllGroups.length > 0) {
    reasons.push(
      `missing_required_group: [${missingAllGroups.map((g) => g.join('|')).join(', ')}]`,
    );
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
    matchedRequired &&
    missingAllGroups.length === 0 &&
    hitForbidden.length === 0 &&
    activeClaimViolations.length === 0;
  const passed = answerPassed && retrievalPassed;
  return {
    caseId: testCase.id,
    dimension: testCase.dimension,
    split: testCase.split ?? 'dev',
    passed,
    recallAtK,
    recallAt3,
    recallAt5,
    mrr,
    retrievalPassed,
    answerPassed,
    reasons,
    ...meta,
  };
}

function summarizeSplit(results: readonly MemoryCaseGrade[]): MemorySplitSummary {
  const total = results.length;
  if (total === 0) {
    return {
      total: 0,
      passed: 0,
      passRate: 0,
      meanRecallAtK: 0,
      meanRecallAt3: 0,
      meanRecallAt5: 0,
      meanMrr: 0,
      answerPassRate: 0,
    };
  }
  let passed = 0;
  let recallSum = 0;
  let recall3Sum = 0;
  let recall5Sum = 0;
  let mrrSum = 0;
  let answerPassed = 0;
  for (const r of results) {
    if (r.passed) passed += 1;
    if (r.answerPassed) answerPassed += 1;
    recallSum += r.recallAtK;
    recall3Sum += r.recallAt3 ?? r.recallAtK;
    recall5Sum += r.recallAt5 ?? r.recallAtK;
    mrrSum += r.mrr;
  }
  return {
    total,
    passed,
    passRate: passed / total,
    meanRecallAtK: recallSum / total,
    meanRecallAt3: recall3Sum / total,
    meanRecallAt5: recall5Sum / total,
    meanMrr: mrrSum / total,
    answerPassRate: answerPassed / total,
  };
}

export function summarizeMemorySuite(results: readonly MemoryCaseGrade[]): MemorySuiteSummary {
  const byDimension = Object.fromEntries(
    MEMORY_DIMENSIONS.map((dim) => [dim, { total: 0, passed: 0, passRate: 0, meanMrr: 0 }]),
  ) as Record<
    MemoryDimension,
    { total: number; passed: number; passRate: number; meanMrr: number }
  >;
  const dimMrrSum = Object.fromEntries(MEMORY_DIMENSIONS.map((dim) => [dim, 0])) as Record<
    MemoryDimension,
    number
  >;
  let passed = 0;
  let retrievalPassed = 0;
  let answerPassed = 0;
  let recallSum = 0;
  let recall3Sum = 0;
  let recall5Sum = 0;
  let mrrSum = 0;
  let writePrecisionSum = 0;
  let writeRecallSum = 0;
  let writeCount = 0;
  for (const r of results) {
    byDimension[r.dimension].total += 1;
    dimMrrSum[r.dimension] += r.mrr;
    if (r.passed) {
      passed += 1;
      byDimension[r.dimension].passed += 1;
    }
    if (r.retrievalPassed) retrievalPassed += 1;
    if (r.answerPassed) answerPassed += 1;
    recallSum += r.recallAtK;
    recall3Sum += r.recallAt3 ?? r.recallAtK;
    recall5Sum += r.recallAt5 ?? r.recallAtK;
    mrrSum += r.mrr;
    if (r.writePrecision !== undefined && r.writeRecall !== undefined) {
      writePrecisionSum += r.writePrecision;
      writeRecallSum += r.writeRecall;
      writeCount += 1;
    }
  }
  for (const dim of MEMORY_DIMENSIONS) {
    const bucket = byDimension[dim];
    bucket.passRate = bucket.total === 0 ? 0 : bucket.passed / bucket.total;
    bucket.meanMrr = bucket.total === 0 ? 0 : dimMrrSum[dim] / bucket.total;
  }
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    meanRecallAtK: results.length === 0 ? 0 : recallSum / results.length,
    meanRecallAt3: results.length === 0 ? 0 : recall3Sum / results.length,
    meanRecallAt5: results.length === 0 ? 0 : recall5Sum / results.length,
    meanMrr: results.length === 0 ? 0 : mrrSum / results.length,
    retrievalPassRate: results.length === 0 ? 0 : retrievalPassed / results.length,
    answerPassRate: results.length === 0 ? 0 : answerPassed / results.length,
    meanWritePrecision: writeCount === 0 ? null : writePrecisionSum / writeCount,
    meanWriteRecall: writeCount === 0 ? null : writeRecallSum / writeCount,
    byDimension,
    bySplit: {
      dev: summarizeSplit(results.filter((r) => r.split === 'dev')),
      holdout: summarizeSplit(results.filter((r) => r.split === 'holdout')),
    },
    results: [...results],
  };
}
