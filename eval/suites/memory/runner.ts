import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type BetterSqlite3 from 'better-sqlite3';
import { openMemoryDb } from '../../../apps/server/src/db/client.js';
import { writeMemoryDocumentAtomic } from '../../../apps/server/src/memory/memory-files.js';
import {
  reconcileMemoryFts,
  searchMemoryFts,
} from '../../../apps/server/src/memory/memory-index.js';
import { type EvalAcpRuntime, runEvalAcpScratchPrompt } from '../../harness/acp-coordinator.js';
import {
  isClaudeModelSpec,
  isCodebuddyModelSpec,
  isDoubaoModelSpec,
  isOpenCodeModelSpec,
  runClaudePrompt,
  runCodebuddyPrompt,
  runOpenCodePrompt,
} from '../../harness/cli-model.js';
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

export const DEFAULT_FALLBACK_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_RETRY_DELAY_MS = 2_000;
const ERROR_PREVIEW_MAX_CHARS = 400;
const FALLBACK_ERROR_RE =
  /\b(?:429|502|503|504)\b|resource_exhausted|quota\s+exceeded|overloaded|timed?\s*out|etimedout|econnreset|err_connection_reset|service_unavailable|clientsenddelegateerror|ahanet\s+request\s+failed|aborterror|non-json|empty\s+completion/i;

export function sanitizeErrorPreview(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, ERROR_PREVIEW_MAX_CHARS);
}

export function isFallbackEligibleError(error: unknown): boolean {
  return FALLBACK_ERROR_RE.test(error instanceof Error ? error.message : String(error));
}

async function invokeWithTransientRetry<T>(
  run: () => Promise<T>,
  retryDelayMs: number,
  maxRetries = 1,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= maxRetries || !isFallbackEligibleError(error)) throw error;
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

async function askCliModel(
  explicitModel: string | undefined,
  prompt: string,
): Promise<{ model: string; provider: string; answer: string }> {
  const requestedModel = explicitModel ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_FALLBACK_MODEL;
  if (isDoubaoModelSpec(requestedModel)) {
    const res = await runEvalAcpScratchPrompt({
      modelSpec: requestedModel,
      prompt,
      timeoutMs: 120_000,
    });
    return { model: requestedModel, provider: 'oar-acp', answer: res.text.trim() };
  }
  if (isClaudeModelSpec(requestedModel)) {
    const res = await runClaudePrompt({ modelSpec: requestedModel, prompt, timeoutMs: 120_000 });
    return { model: requestedModel, provider: 'claude-cli', answer: res.text.trim() };
  }
  if (isCodebuddyModelSpec(requestedModel)) {
    const res = await runCodebuddyPrompt({ modelSpec: requestedModel, prompt, timeoutMs: 120_000 });
    return { model: requestedModel, provider: 'codebuddy-cli', answer: res.text.trim() };
  }
  if (isOpenCodeModelSpec(requestedModel)) {
    const res = await runOpenCodePrompt({ modelSpec: requestedModel, prompt, timeoutMs: 120_000 });
    return { model: requestedModel, provider: 'opencode-cli', answer: res.text.trim() };
  }
  throw new Error(
    `unsupported memory eval model "${requestedModel}": use a real CLI/ACP model (doubao/<model>, codebuddy/<free-model>, opencode/<free-model>, or claude/<model>)`,
  );
}

export async function askModelWithFallback(options: {
  explicitModel?: string;
  fallbackModel?: string | null;
  prompt: string;
  retryDelayMs?: number;
  maxRetries?: number;
  invoke?: (
    model: string | undefined,
    prompt: string,
  ) => Promise<{ model: string; provider: string; answer: string }>;
}): Promise<{
  model: string;
  actualModel: string;
  provider: string;
  answer: string;
  fellBack: boolean;
}> {
  const invoke = options.invoke ?? askCliModel;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxRetries = options.maxRetries ?? 1;
  try {
    const res = await invokeWithTransientRetry(
      () => invoke(options.explicitModel, options.prompt),
      retryDelayMs,
      maxRetries,
    );
    return { ...res, actualModel: res.model, fellBack: false };
  } catch (error) {
    const fallback = options.fallbackModel ?? null;
    if (
      fallback === null ||
      fallback === options.explicitModel ||
      !isFallbackEligibleError(error)
    ) {
      throw error;
    }
    const res = await invokeWithTransientRetry(
      () => invoke(fallback, options.prompt),
      retryDelayMs,
      maxRetries,
    );
    return { ...res, actualModel: res.model, fellBack: true };
  }
}

export type MemoryEvalMode = 'real' | 'retrieval-only';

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

async function runMemoryScratchPrompt(options: {
  explicitModel?: string;
  fallbackModel: string | null;
  prompt: string;
  acpRuntime?: EvalAcpRuntime;
  retryDelayMs?: number;
}): Promise<{
  model: string;
  actualModel: string;
  provider: string;
  answer: string;
  fellBack: boolean;
}> {
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const runSingle = async (
    modelSpec: string | undefined,
  ): Promise<{ model: string; provider: string; answer: string }> => {
    const resolved = modelSpec ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_FALLBACK_MODEL;
    if (options.acpRuntime !== undefined || isDoubaoModelSpec(resolved)) {
      const res = await runEvalAcpScratchPrompt({
        modelSpec: resolved,
        prompt: options.prompt,
        timeoutMs: 120_000,
        ...(options.acpRuntime !== undefined ? { acpRuntime: options.acpRuntime } : {}),
      });
      return { model: resolved, provider: 'oar-acp', answer: res.text.trim() };
    }
    const out = await askModelWithFallback({
      explicitModel: resolved,
      fallbackModel: null,
      prompt: options.prompt,
      retryDelayMs,
      maxRetries: 0,
    });
    return { model: out.actualModel, provider: out.provider, answer: out.answer };
  };
  const runWithRetry = async (
    modelSpec: string | undefined,
  ): Promise<{ model: string; provider: string; answer: string }> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await runSingle(modelSpec);
      } catch (error) {
        if (attempt >= 1 || !isFallbackEligibleError(error)) throw error;
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  };
  try {
    const res = await runWithRetry(options.explicitModel);
    return { ...res, actualModel: res.model, fellBack: false };
  } catch (error) {
    const fallback = options.fallbackModel;
    if (
      fallback === null ||
      fallback === options.explicitModel ||
      !isFallbackEligibleError(error)
    ) {
      throw error;
    }
    const res = await runWithRetry(fallback);
    return { ...res, actualModel: res.model, fellBack: true };
  }
}

export async function executeMemoryCase(options: {
  testCase: MemoryEvalCase;
  mode: MemoryEvalMode;
  explicitModel?: string;
  fallbackModel: string | null;
  acpRuntime?: EvalAcpRuntime;
  retryDelayMs?: number;
}): Promise<{ grade: MemoryCaseGrade; model: string; provider: string; fellBack: boolean }> {
  const { testCase, mode, explicitModel, fallbackModel, acpRuntime, retryDelayMs } = options;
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

  try {
    if (testCase.dimension === 'compaction-retention') {
      let actualModel = explicitModel ?? DEFAULT_FALLBACK_MODEL;
      let provider = 'production-real';
      let fellBack = false;
      const res = await runCompactionRetentionReal({
        testCase,
        summarize: async (prompt) => {
          const out = await runMemoryScratchPrompt({
            ...(explicitModel !== undefined ? { explicitModel } : {}),
            fallbackModel,
            prompt,
            ...(acpRuntime !== undefined ? { acpRuntime } : {}),
            ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          });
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
      let actualModel = explicitModel ?? DEFAULT_FALLBACK_MODEL;
      let provider = 'production-real';
      let fellBack = false;
      const res = await runWriteCurationReal({
        testCase,
        curate: async (prompt) => {
          const out = await runMemoryScratchPrompt({
            ...(explicitModel !== undefined ? { explicitModel } : {}),
            fallbackModel,
            prompt,
            ...(acpRuntime !== undefined ? { acpRuntime } : {}),
            ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          });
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
        ...(coord.chainTrace !== undefined ? { chainTrace: coord.chainTrace } : {}),
      },
      model: coord.actualModel,
      provider: isDoubaoModelSpec(coord.actualModel)
        ? 'real-coordinator/doubao-cli'
        : isCodebuddyModelSpec(coord.actualModel)
          ? 'real-coordinator/codebuddy-cli'
          : isOpenCodeModelSpec(coord.actualModel)
            ? 'real-coordinator/opencode-cli'
            : isClaudeModelSpec(coord.actualModel)
              ? 'real-coordinator/claude-cli'
              : 'real-coordinator',
      fellBack: coord.fellBack,
    };
  } catch (error) {
    const model = fallbackModel ?? explicitModel ?? DEFAULT_FALLBACK_MODEL;
    return {
      grade: infraErrorGrade(testCase, 'real', model, error, Date.now() - startedAt),
      model,
      provider: 'error',
      fellBack: false,
    };
  }
}

export interface MemoryRunnerCliOptions {
  explicitModel?: string;
  fallbackModel: string | null;
  mode: MemoryEvalMode;
  dimension: MemoryDimension | null;
  split: MemorySplit | 'all';
  caseIds: Set<string> | null;
  limit: number | null;
  concurrency: number;
  outPath: string | null;
  htmlOutPath: string | null;
}

export function parseMemoryRunnerArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): MemoryRunnerCliOptions {
  let explicitModel: string | undefined;
  let fallbackModel: string | null = env.CAIRN_EVAL_FALLBACK_MODEL ?? DEFAULT_FALLBACK_MODEL;
  let mode: MemoryEvalMode = 'real';
  let dimension: MemoryDimension | null = null;
  let split: MemorySplit | 'all' = 'all';
  let caseIds: Set<string> | null = null;
  let limit: number | null = null;
  let concurrency = 1;
  let outPath: string | null = null;
  let htmlOutPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) explicitModel = args[++i];
    else if (args[i] === '--mode' && args[i + 1]) {
      const raw = args[++i];
      if (raw === 'real' || raw === 'retrieval-only') mode = raw;
      else
        throw new Error(
          `Invalid --mode value: ${String(raw)} (expected real|retrieval-only; prompt mode is retired)`,
        );
    } else if (args[i] === '--fallback-model' && args[i + 1]) {
      const next = args[++i] ?? '';
      fallbackModel = next === 'none' || next === '' ? null : next;
    } else if (args[i] === '--dimension' && args[i + 1]) {
      dimension = (args[++i] as MemoryDimension) ?? null;
    } else if (args[i] === '--split' && args[i + 1]) {
      const raw = args[++i];
      if (raw === 'dev' || raw === 'holdout' || raw === 'all') split = raw;
      else throw new Error(`Invalid --split value: ${String(raw)}`);
    } else if ((args[i] === '--cases' || args[i] === '--ids') && args[i + 1]) {
      caseIds = new Set(
        (args[++i] ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (args[i] === '--limit' && args[i + 1]) {
      limit = Math.max(1, Number(args[++i]));
    } else if (args[i] === '--concurrency' && args[i + 1]) {
      const raw = Number(args[++i]);
      concurrency = Number.isFinite(raw) ? Math.max(1, Math.min(6, Math.trunc(raw))) : 1;
    } else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
    else if (args[i] === '--html-out' && args[i + 1]) htmlOutPath = args[++i] ?? null;
  }
  return {
    ...(explicitModel !== undefined ? { explicitModel } : {}),
    fallbackModel,
    mode,
    dimension,
    split,
    caseIds,
    limit,
    concurrency,
    outPath,
    htmlOutPath,
  };
}

async function main(): Promise<void> {
  const {
    explicitModel,
    fallbackModel,
    mode,
    dimension,
    split,
    caseIds,
    limit,
    concurrency,
    outPath,
    htmlOutPath,
  } = parseMemoryRunnerArgs(process.argv.slice(2));
  let selected = loadMemoryCases({ split, dimension });
  if (caseIds !== null) selected = selected.filter((c) => caseIds.has(c.id));
  if (limit !== null) selected = selected.slice(0, limit);
  const candidateModel = explicitModel ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_FALLBACK_MODEL;
  let resolvedModel = mode === 'retrieval-only' ? 'sqlite-fts5-deterministic' : candidateModel;
  let resolvedProvider = mode === 'retrieval-only' ? 'local-fts5' : 'real-coordinator';
  let fallbackCount = 0;
  let infraErrorCount = 0;
  const grades: MemoryCaseGrade[] = new Array(selected.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency, Math.max(1, selected.length));
  const worker = async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= selected.length) return;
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
      grades[i] = outcome.grade;
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const orderedGrades = grades.filter((g): g is MemoryCaseGrade => g !== undefined);
  const summary = {
    mode,
    model: resolvedModel,
    fallbackModel,
    fallbackCount,
    infraErrorCount,
    provider: resolvedProvider,
    ...summarizeMemorySuite(orderedGrades),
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
