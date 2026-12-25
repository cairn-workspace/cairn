import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type BetterSqlite3 from 'better-sqlite3';
import { openMemoryDb } from '../../apps/server/src/db/client.js';
import {
  reconcileMemoryFts,
  searchMemoryFts,
  writeMemoryDocumentAtomic,
} from '../../apps/server/src/services/memory/memory-files.js';
import { isClaudeModelSpec, isDoubaoModelSpec } from '../harness/cli-model.js';
import { loadMemoryCases } from './datasets/index.js';
import {
  gradeMemoryCase,
  type MemoryCaseGrade,
  scoreMrr,
  scoreRecallAtK,
  summarizeMemorySuite,
} from './grader.js';
import { expandCaseEntriesWithDistractors } from './haystack.js';
import {
  type AskHttpFallbackOptions,
  askHttpTargetsWithFallback,
  askModelWithFallback,
  askOpenAiCompatible,
  DEFAULT_CLI_MODEL,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_RETRY_DELAY_MS,
  type EvalHttpTarget,
  isFallbackEligibleError,
  resolveEvalHttpTarget,
  resolveEvalHttpTargets,
  sanitizeErrorPreview,
} from './http-model.js';
import { buildMemoryPrompt } from './prompts.js';
import {
  runCompactionRetentionReal,
  runWriteCurationProduction,
  runWriteCurationReal,
} from './real-chain.js';
import { runReadCaseViaRealCoordinator } from './real-coordinator.js';
import { buildMemoryHtmlReport, writeTextWithParents } from './report.js';
import {
  isReadDimension,
  type MemoryDimension,
  type MemoryEntrySeed,
  type MemoryEvalCase,
  type MemorySplit,
} from './schema.js';

export {
  type AskHttpFallbackOptions,
  askHttpTargetsWithFallback,
  askModelWithFallback,
  askOpenAiCompatible,
  buildMemoryPrompt,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_RETRY_DELAY_MS,
  type EvalHttpTarget,
  isFallbackEligibleError,
  resolveEvalHttpTarget,
  resolveEvalHttpTargets,
};

export type MemoryEvalMode = 'real' | 'retrieval-only' | 'prompt';

const EVAL_TEAM_ID = 'eval-memory-team';

function safeMemoryDocName(id: string, index: number): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return cleaned.length > 0 ? cleaned : `entry_${index}`;
}

export function retrieveTopMemories(
  testCase: MemoryEvalCase,
  topK = 5,
): Array<{ id: string; timestamp: string; text: string }> {
  if (!isReadDimension(testCase.dimension)) return [];
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-memory-eval-'));
  const db = openMemoryDb();
  const sqlite = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  try {
    const scope = { teamId: EVAL_TEAM_ID };
    const sortedEntries = expandCaseEntriesWithDistractors(testCase).sort((a, b) => {
      const ta = Date.parse(a.timestamp);
      const tb = Date.parse(b.timestamp);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return a.timestamp.localeCompare(b.timestamp);
    });
    const entryByRelPath = new Map<string, MemoryEntrySeed>();
    for (let i = 0; i < sortedEntries.length; i += 1) {
      const entry = sortedEntries[i];
      if (!entry) continue;
      const relPath = `memory/${safeMemoryDocName(entry.id, i)}.md`;
      const content = `# ${entry.id}\n\n[${entry.timestamp}] ${entry.text}\n`;
      const written = writeMemoryDocumentAtomic(
        { db, dataDir },
        { scope, relPath, content, createOnly: true, actor: 'coordinator' },
      );
      const parsedMs = Date.parse(entry.timestamp);
      if (Number.isFinite(parsedMs)) {
        const tsDate = new Date(parsedMs);
        utimesSync(written.document.absPath, tsDate, tsDate);
      }
      entryByRelPath.set(written.document.relPath, entry);
    }
    reconcileMemoryFts(db, dataDir, { teamId: EVAL_TEAM_ID });
    const { hits } = searchMemoryFts(db, {
      teamId: EVAL_TEAM_ID,
      query: testCase.query,
      limit: Math.max(1, topK),
    });
    return hits
      .map((hit) => entryByRelPath.get(hit.relPath))
      .filter((entry): entry is MemoryEntrySeed => entry !== undefined)
      .slice(0, topK)
      .map((entry) => ({ id: entry.id, timestamp: entry.timestamp, text: entry.text }));
  } finally {
    sqlite.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function infraErrorGrade(
  testCase: MemoryEvalCase,
  mode: MemoryCaseGrade['mode'],
  model: string,
  error: unknown,
  wallMs: number,
): MemoryCaseGrade {
  return {
    caseId: testCase.id,
    dimension: testCase.dimension,
    split: testCase.split ?? 'dev',
    mode,
    verdict: 'INFRA_ERROR',
    passed: false,
    recallAtK: 0,
    mrr: 0,
    retrievalPassed: false,
    answerPassed: false,
    actualModel: model,
    fellBack: false,
    wallMs,
    reasons: [
      `infra_error: ${sanitizeErrorPreview(error instanceof Error ? error.message : String(error))}`,
    ],
  };
}

export async function runMemoryCaseSafe(options: {
  testCase: MemoryEvalCase;
  retrieved: readonly { id: string; timestamp: string; text: string }[];
  explicitModel?: string;
  fallbackModel?: string | null;
  retryDelayMs?: number;
  maxRetries?: number;
  invoke?: (
    model: string | undefined,
    prompt: string,
  ) => Promise<{ model: string; provider: string; answer: string }>;
}): Promise<{ grade: MemoryCaseGrade; model: string; provider: string; fellBack: boolean }> {
  const startedAt = Date.now();
  const { testCase, retrieved } = options;
  const prompt = buildMemoryPrompt(testCase, retrieved);
  try {
    const res = await askModelWithFallback({ ...options, prompt });
    const graded = gradeMemoryCase(testCase, {
      retrievedIds: retrieved.map((r) => r.id),
      answer: res.answer,
      actualModel: res.actualModel,
      fellBack: res.fellBack,
    });
    return {
      grade: {
        ...graded,
        mode: 'prompt',
        verdict: graded.passed ? 'PASS' : 'FAIL',
        retrievedIds: retrieved.map((r) => r.id),
        wallMs: Date.now() - startedAt,
        answerPreview: res.answer.slice(0, 300),
      },
      model: res.actualModel,
      provider: res.provider,
      fellBack: res.fellBack,
    };
  } catch (error) {
    const model = options.fallbackModel ?? options.explicitModel ?? DEFAULT_CLI_MODEL;
    return {
      grade: infraErrorGrade(testCase, 'prompt', model, error, Date.now() - startedAt),
      model,
      provider: 'error',
      fellBack: false,
    };
  }
}

export function runRetrievalOnlyCase(testCase: MemoryEvalCase): MemoryCaseGrade {
  const startedAt = Date.now();
  const retrieved = retrieveTopMemories(testCase, 5);
  const retrievedIds = retrieved.map((r) => r.id);
  const recallAtK = scoreRecallAtK(testCase.expectedMemoryIds, retrievedIds);
  const recallAt3 = scoreRecallAtK(testCase.expectedMemoryIds, retrievedIds.slice(0, 3));
  const recallAt5 = scoreRecallAtK(testCase.expectedMemoryIds, retrievedIds.slice(0, 5));
  const mrr = scoreMrr(testCase.expectedMemoryIds, retrievedIds);
  const strictTop3 =
    testCase.expectedMemoryIds.length > 0 && testCase.expectedMemoryIds.length <= 3;
  const retrievalPassed =
    testCase.expectAbstention || (strictTop3 ? recallAt3 >= 1 : recallAtK >= 1);
  return {
    caseId: testCase.id,
    dimension: testCase.dimension,
    split: testCase.split ?? 'dev',
    mode: 'retrieval-only',
    verdict: retrievalPassed ? 'PASS' : 'FAIL',
    passed: retrievalPassed,
    recallAtK,
    recallAt3,
    recallAt5,
    mrr,
    retrievalPassed,
    answerPassed: true,
    retrievedIds,
    wallMs: Date.now() - startedAt,
    reasons: retrievalPassed
      ? []
      : [
          `${strictTop3 ? 'recall@3_miss' : 'recall_miss'}: retrieved ${retrievedIds.join(',') || 'none'}, expected ${testCase.expectedMemoryIds.join(',')}`,
        ],
  };
}

export async function executeMemoryCase(options: {
  testCase: MemoryEvalCase;
  mode: MemoryEvalMode;
  explicitModel?: string;
  fallbackModel: string | null;
}): Promise<{ grade: MemoryCaseGrade; model: string; provider: string; fellBack: boolean }> {
  const { testCase, mode, explicitModel, fallbackModel } = options;
  const startedAt = Date.now();
  if (mode === 'retrieval-only') {
    if (isReadDimension(testCase.dimension)) {
      return {
        grade: runRetrievalOnlyCase(testCase),
        model: 'sqlite-fts5-deterministic',
        provider: 'local-fts5',
        fellBack: false,
      };
    }
    if (testCase.dimension === 'write-curation' && testCase.curation !== undefined) {
      const prod = runWriteCurationProduction(testCase.curation);
      const graded = gradeMemoryCase(testCase, {
        answer: JSON.stringify(prod.productionFiltered),
        persistedItems: prod.productionFiltered,
        actualModel: 'cairn-autodream-deterministic',
        fellBack: false,
      });
      return {
        grade: {
          ...graded,
          mode: 'real-deterministic',
          verdict: graded.passed ? 'PASS' : 'FAIL',
          productionFiltered: prod.productionFiltered,
          secretsRedacted: prod.secretsRedacted,
          secretLeakCount: prod.secretLeakCount,
          productionWritePrecision: prod.productionScore.writePrecision,
          productionWriteRecall: prod.productionScore.writeRecall,
          productionSecretLeakCount: prod.secretLeakCount,
          wallMs: Date.now() - startedAt,
        },
        model: 'cairn-autodream-deterministic',
        provider: 'production-deterministic',
        fellBack: false,
      };
    }
    const res = await runCompactionRetentionReal({ testCase });
    const graded = gradeMemoryCase(testCase, {
      answer: res.summaryText,
      actualModel: 'cairn-compaction-deterministic',
      fellBack: false,
    });
    return {
      grade: {
        ...graded,
        mode: 'real-deterministic',
        verdict: graded.passed ? 'PASS' : 'FAIL',
        compactionSource: res.source,
        compactionCached: res.cachedVerified,
        wallMs: Date.now() - startedAt,
        answerPreview: res.summaryText.slice(0, 300),
      },
      model: 'cairn-compaction-deterministic',
      provider: 'production-deterministic',
      fellBack: false,
    };
  }

  if (mode === 'prompt') {
    const retrieved = isReadDimension(testCase.dimension) ? retrieveTopMemories(testCase, 5) : [];
    return runMemoryCaseSafe({ testCase, retrieved, explicitModel, fallbackModel });
  }

  try {
    if (testCase.dimension === 'compaction-retention') {
      let actualModel = explicitModel ?? DEFAULT_CLI_MODEL;
      let provider = 'production-real';
      let fellBack = false;
      const res = await runCompactionRetentionReal({
        testCase,
        summarize: async (prompt) => {
          const out = await askModelWithFallback({ explicitModel, fallbackModel, prompt });
          actualModel = out.actualModel;
          provider = out.provider;
          fellBack = fellBack || out.fellBack;
          return out.answer;
        },
      });
      const graded = gradeMemoryCase(testCase, {
        answer: res.summaryText,
        actualModel,
        fellBack,
      });
      return {
        grade: {
          ...graded,
          mode: 'real',
          verdict: graded.passed ? 'PASS' : 'FAIL',
          compactionSource: res.source,
          compactionCached: res.cachedVerified,
          wallMs: Date.now() - startedAt,
          answerPreview: res.summaryText.slice(0, 300),
        },
        model: actualModel,
        provider,
        fellBack,
      };
    }

    if (testCase.dimension === 'write-curation') {
      let actualModel = explicitModel ?? DEFAULT_CLI_MODEL;
      let provider = 'production-real';
      let fellBack = false;
      const res = await runWriteCurationReal({
        testCase,
        curate: async (prompt) => {
          const out = await askModelWithFallback({ explicitModel, fallbackModel, prompt });
          actualModel = out.actualModel;
          provider = out.provider;
          fellBack = fellBack || out.fellBack;
          return out.answer;
        },
      });
      const graded = gradeMemoryCase(testCase, {
        answer: JSON.stringify(res.persistedItems),
        persistedItems: res.persistedItems,
        actualModel,
        fellBack,
      });
      return {
        grade: {
          ...graded,
          mode: 'real',
          verdict: graded.passed ? 'PASS' : 'FAIL',
          productionFiltered: res.production.productionFiltered,
          secretsRedacted: res.production.secretsRedacted + res.postGateRedacted,
          secretLeakCount: res.secretLeakCount,
          productionWritePrecision: res.production.productionScore.writePrecision,
          productionWriteRecall: res.production.productionScore.writeRecall,
          productionSecretLeakCount: res.production.secretLeakCount,
          wallMs: Date.now() - startedAt,
          answerPreview: JSON.stringify(res.persistedItems).slice(0, 300),
        },
        model: actualModel,
        provider,
        fellBack,
      };
    }

    const coord = await runReadCaseViaRealCoordinator({
      testCase,
      requestedModel: explicitModel,
      fallbackModel,
    });
    const graded = gradeMemoryCase(testCase, {
      retrievedIds: coord.retrievedIds,
      answer: coord.answer,
      actualModel: coord.actualModel,
      fellBack: coord.fellBack,
    });
    return {
      grade: {
        ...graded,
        mode: 'real',
        verdict: graded.passed ? 'PASS' : 'FAIL',
        retrievedIds: coord.retrievedIds,
        toolCallCount: coord.toolCalls.length,
        wallMs: coord.wallMs,
        answerPreview: coord.answer.slice(0, 300),
      },
      model: coord.actualModel,
      provider: isDoubaoModelSpec(coord.actualModel)
        ? 'real-coordinator/doubao-cli'
        : isClaudeModelSpec(coord.actualModel)
          ? 'real-coordinator/claude-cli'
          : 'real-coordinator',
      fellBack: coord.fellBack,
    };
  } catch (error) {
    const model = fallbackModel ?? explicitModel ?? DEFAULT_CLI_MODEL;
    return {
      grade: infraErrorGrade(testCase, 'real', model, error, Date.now() - startedAt),
      model,
      provider: 'error',
      fellBack: false,
    };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let explicitModel: string | undefined;
  let fallbackModel: string | null =
    process.env.CAIRN_EVAL_FALLBACK_MODEL ?? DEFAULT_FALLBACK_MODEL;
  let mode: MemoryEvalMode = 'real';
  let dimension: MemoryDimension | null = null;
  let split: MemorySplit | 'all' = 'all';
  let caseIds: Set<string> | null = null;
  let limit: number | null = null;
  let outPath: string | null = null;
  let htmlOutPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) explicitModel = args[++i];
    else if (args[i] === '--mode' && args[i + 1]) {
      const raw = args[++i];
      if (raw === 'real' || raw === 'retrieval-only' || raw === 'prompt') mode = raw;
      else throw new Error(`Invalid --mode value: ${String(raw)}`);
    } else if (args[i] === '--fallback-model' && args[i + 1]) {
      const next = args[++i] ?? '';
      fallbackModel = next === 'none' || next === '' ? null : next;
    } else if (args[i] === '--dimension' && args[i + 1]) {
      dimension = (args[++i] as MemoryDimension) ?? null;
    } else if (args[i] === '--split' && args[i + 1]) {
      const raw = args[++i];
      if (raw === 'dev' || raw === 'holdout' || raw === 'all') split = raw;
      else throw new Error(`Invalid --split value: ${String(raw)}`);
    } else if (args[i] === '--cases' && args[i + 1]) {
      caseIds = new Set(
        (args[++i] ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (args[i] === '--limit' && args[i + 1]) {
      limit = Math.max(1, Number(args[++i]));
    } else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
    else if (args[i] === '--html-out' && args[i + 1]) htmlOutPath = args[++i] ?? null;
  }
  let selected = loadMemoryCases({ split, dimension });
  if (caseIds !== null) selected = selected.filter((c) => caseIds.has(c.id));
  if (limit !== null) selected = selected.slice(0, limit);
  const candidateModel = explicitModel ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_CLI_MODEL;
  let resolvedModel = mode === 'retrieval-only' ? 'sqlite-fts5-deterministic' : candidateModel;
  let resolvedProvider = mode === 'retrieval-only' ? 'local-fts5' : 'real-coordinator';
  let fallbackCount = 0;
  let infraErrorCount = 0;
  const grades: MemoryCaseGrade[] = [];
  for (let i = 0; i < selected.length; i += 1) {
    const testCase = selected[i];
    if (!testCase) continue;
    const outcome = await executeMemoryCase({ testCase, mode, explicitModel, fallbackModel });
    if (outcome.fellBack) fallbackCount += 1;
    if (outcome.grade.verdict === 'INFRA_ERROR') infraErrorCount += 1;
    else {
      resolvedModel = outcome.model;
      resolvedProvider = outcome.provider;
    }
    process.stderr.write(
      `[eval/memory:${mode}] ${i + 1}/${selected.length} ${testCase.id} ${outcome.grade.verdict} via ${outcome.provider} (${outcome.model}${outcome.fellBack ? ', fallback' : ''})\n`,
    );
    grades.push(outcome.grade);
  }
  const summary = {
    mode,
    model: resolvedModel,
    fallbackModel,
    fallbackCount,
    infraErrorCount,
    provider: resolvedProvider,
    ...summarizeMemorySuite(grades),
  };
  if (outPath !== null) writeTextWithParents(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  if (htmlOutPath !== null) {
    writeTextWithParents(
      htmlOutPath,
      buildMemoryHtmlReport({
        title: `Cairn Memory Real-Chain Evaluation (${mode})`,
        suiteLabel: `memory-${mode}`,
        model: resolvedModel,
        mode,
        summary,
      }),
    );
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
