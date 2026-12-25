import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type BetterSqlite3 from 'better-sqlite3';
import { openMemoryDb } from '../../apps/server/src/db/client.js';
import {
  reconcileMemoryFts,
  searchMemoryFts,
  writeMemoryDocumentAtomic,
} from '../../apps/server/src/services/memory/memory-files.js';
import {
  isClaudeModelSpec,
  isDoubaoModelSpec,
  runClaudePrompt,
  runDoubaoPrompt,
} from '../harness/cli-model.js';
import { loadMemoryCases } from './datasets/index.js';
import { gradeMemoryCase, summarizeMemorySuite } from './grader.js';
import { expandCaseEntriesWithDistractors } from './haystack.js';
import { buildMemoryPrompt } from './prompts.js';

export { buildMemoryPrompt } from './prompts.js';

import {
  isReadDimension,
  type MemoryDimension,
  type MemoryEntrySeed,
  type MemoryEvalCase,
  type MemorySplit,
} from './schema.js';

const execFileAsync = promisify(execFile);
export const DEFAULT_FALLBACK_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_RETRY_DELAY_MS = 2_000;
const DEFAULT_CLI_MODEL = 'google/gemini-3.5-flash';
const FALLBACK_ERROR_RE =
  /\b(?:429|502|503|504)\b|resource_exhausted|quota\s+exceeded|overloaded|timed?\s*out|etimedout|econnreset|err_connection_reset|service_unavailable|clientsenddelegateerror|ahanet\s+request\s+failed|aborterror|all\s+eval\s+http\s+providers\s+failed|non-json|empty\s+completion/i;
const DEFAULT_GITHUB_MODELS_ENDPOINT = 'https://models.github.ai/inference/chat/completions';
const DEFAULT_GITHUB_MODELS_MODEL = 'openai/gpt-4o-mini';
const DEFAULT_OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_OPENROUTER_MODEL = 'openrouter/free';
const DEFAULT_GOOGLE_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const DEFAULT_GOOGLE_MODEL = 'gemini-3.5-flash';
const DEFAULT_OPENCODE_ENDPOINT = 'https://opencode.ai/zen/v1/chat/completions';
const DEFAULT_OPENCODE_MODEL = 'deepseek-v4.1-flash-free';
const OPENROUTER_HEADERS: Record<string, string> = {
  'HTTP-Referer': 'https://cairne.org',
  'X-Title': 'Cairn Eval',
};
const GITHUB_MODELS_HEADERS: Record<string, string> = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};
const FAILOVER_HTTP_STATUSES = new Set([401, 402, 403, 404, 429]);
const ERROR_PREVIEW_MAX_CHARS = 400;
const EVAL_TEAM_ID = 'eval-memory-team';

export interface EvalHttpTarget {
  endpoint: string;
  apiKey: string;
  model: string;
  provider: 'custom' | 'github-models' | 'opencode' | 'openrouter' | 'google';
  headers?: Record<string, string>;
}

class EvalHttpError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'EvalHttpError';
    this.retryable = retryable;
  }
}

let preferredProvider: EvalHttpTarget['provider'] | null = null;

function sanitizePreview(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, ERROR_PREVIEW_MAX_CHARS);
}

function isFailoverStatus(status: number): boolean {
  return FAILOVER_HTTP_STATUSES.has(status) || (status >= 500 && status <= 599);
}

function normalizeChatCompletionsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function resolveEvalHttpTargets(
  explicitModel?: string,
  env: NodeJS.ProcessEnv = process.env,
): EvalHttpTarget[] {
  const modelOverride = explicitModel?.trim() || env.CAIRN_EVAL_MODEL?.trim() || undefined;
  const targets: EvalHttpTarget[] = [];
  const customBase = env.CAIRN_EVAL_API_BASE?.trim();
  const customKey = env.CAIRN_EVAL_API_KEY?.trim();
  if (customBase && customKey) {
    targets.push({
      endpoint: normalizeChatCompletionsUrl(customBase),
      apiKey: customKey,
      model: modelOverride ?? DEFAULT_GITHUB_MODELS_MODEL,
      provider: 'custom',
    });
  }
  const googleKey = env.GOOGLE_API_KEY?.trim();
  if (googleKey) {
    targets.push({
      endpoint: DEFAULT_GOOGLE_ENDPOINT,
      apiKey: googleKey,
      model: modelOverride ?? (env.CAIRN_EVAL_GOOGLE_MODEL?.trim() || DEFAULT_GOOGLE_MODEL),
      provider: 'google',
    });
  }
  const openrouterKey = env.OPENROUTER_API_KEY?.trim();
  if (openrouterKey) {
    targets.push({
      endpoint: DEFAULT_OPENROUTER_ENDPOINT,
      apiKey: openrouterKey,
      model: modelOverride ?? DEFAULT_OPENROUTER_MODEL,
      provider: 'openrouter',
      headers: { ...OPENROUTER_HEADERS },
    });
  }
  const opencodeKey = env.OPENCODE_API_KEY?.trim();
  if (opencodeKey) {
    targets.push({
      endpoint: DEFAULT_OPENCODE_ENDPOINT,
      apiKey: opencodeKey,
      model: modelOverride ?? DEFAULT_OPENCODE_MODEL,
      provider: 'opencode',
    });
  }
  const githubToken = env.GITHUB_TOKEN?.trim();
  if (githubToken) {
    targets.push({
      endpoint: DEFAULT_GITHUB_MODELS_ENDPOINT,
      apiKey: githubToken,
      model: modelOverride ?? DEFAULT_GITHUB_MODELS_MODEL,
      provider: 'github-models',
      headers: { ...GITHUB_MODELS_HEADERS },
    });
  }
  return targets;
}

export function resolveEvalHttpTarget(
  explicitModel?: string,
  env: NodeJS.ProcessEnv = process.env,
): EvalHttpTarget | null {
  return resolveEvalHttpTargets(explicitModel, env)[0] ?? null;
}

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
        {
          scope,
          relPath,
          content,
          createOnly: true,
          actor: 'coordinator',
        },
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
      .map((entry) => ({
        id: entry.id,
        timestamp: entry.timestamp,
        text: entry.text,
      }));
  } finally {
    sqlite.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

interface ChatCompletionPayload {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
}

export async function askOpenAiCompatible(
  target: EvalHttpTarget,
  prompt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let response: Response;
  let rawText = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    response = await fetchImpl(target.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.apiKey}`,
        'Content-Type': 'application/json',
        ...(target.headers ?? {}),
      },
      body: JSON.stringify({
        model: target.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    rawText = await response.text().catch(() => '');
    if (response.status === 200 && rawText.trim().length === 0 && attempt === 0) {
      continue;
    }
    if (!response.ok) {
      throw new EvalHttpError(
        `eval HTTP provider ${target.provider} failed (${response.status}): ${sanitizePreview(rawText)}`,
        isFailoverStatus(response.status),
      );
    }
    let payload: ChatCompletionPayload;
    try {
      payload = JSON.parse(rawText) as ChatCompletionPayload;
    } catch {
      throw new EvalHttpError(
        `eval HTTP provider ${target.provider} returned non-JSON (${response.status}): ${sanitizePreview(rawText)}`,
        true,
      );
    }
    const rawContent = payload?.choices?.[0]?.message?.content;
    let text = '';
    if (typeof rawContent === 'string') {
      text = rawContent.trim();
    } else if (Array.isArray(rawContent)) {
      text = rawContent
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    }
    if (text.length === 0) {
      throw new EvalHttpError(
        `eval HTTP provider ${target.provider} returned empty completion (${response.status})`,
        true,
      );
    }
    return text;
  }
  throw new EvalHttpError(`eval HTTP provider ${target.provider} returned non-JSON (200):`, true);
}

export interface AskHttpFallbackOptions {
  fetchImpl?: typeof fetch;
  preferredProvider?: EvalHttpTarget['provider'] | null;
  onWarn?: (message: string) => void;
}

function orderTargetsByPreference(
  targets: readonly EvalHttpTarget[],
  preferred: EvalHttpTarget['provider'] | null,
): EvalHttpTarget[] {
  if (preferred === null) return [...targets];
  const idx = targets.findIndex((t) => t.provider === preferred);
  if (idx <= 0) return [...targets];
  const chosen = targets[idx];
  if (!chosen) return [...targets];
  return [chosen, ...targets.slice(0, idx), ...targets.slice(idx + 1)];
}

export async function askHttpTargetsWithFallback(
  targets: readonly EvalHttpTarget[],
  prompt: string,
  options: AskHttpFallbackOptions = {},
): Promise<{ model: string; provider: EvalHttpTarget['provider']; answer: string }> {
  const ordered = orderTargetsByPreference(targets, options.preferredProvider ?? null);
  const fetchImpl = options.fetchImpl ?? fetch;
  const onWarn = options.onWarn ?? ((message: string) => process.stderr.write(`${message}\n`));
  const failures: string[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const target = ordered[i];
    if (!target) continue;
    try {
      const answer = await askOpenAiCompatible(target, prompt, fetchImpl);
      return { model: target.model, provider: target.provider, answer };
    } catch (error) {
      if (error instanceof EvalHttpError && !error.retryable) throw error;
      const reason = sanitizePreview(error instanceof Error ? error.message : String(error));
      failures.push(`${target.provider}: ${reason}`);
      if (i < ordered.length - 1) {
        onWarn(
          `[eval/memory] provider ${target.provider} failed (${reason}), trying next provider`,
        );
      }
    }
  }
  throw new Error(`all eval HTTP providers failed: ${failures.join(' | ')}`);
}

export function isFallbackEligibleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return FALLBACK_ERROR_RE.test(message);
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function invokeWithTransientRetry<T>(
  run: () => Promise<T>,
  retryDelayMs: number,
  maxRetries = 1,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= maxRetries || !isFallbackEligibleError(error)) {
        throw error;
      }
      attempt += 1;
      await waitMs(retryDelayMs);
    }
  }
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
  const invoke = options.invoke ?? askModel;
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
}): Promise<{
  grade: ReturnType<typeof gradeMemoryCase>;
  model: string;
  provider: string;
  fellBack: boolean;
}> {
  const { testCase, retrieved } = options;
  const prompt = buildMemoryPrompt(testCase, retrieved);
  try {
    const res = await askModelWithFallback({
      explicitModel: options.explicitModel,
      fallbackModel: options.fallbackModel,
      prompt,
      retryDelayMs: options.retryDelayMs,
      maxRetries: options.maxRetries,
      invoke: options.invoke,
    });
    const graded = gradeMemoryCase(testCase, {
      retrievedIds: retrieved.map((r) => r.id),
      answer: res.answer,
      actualModel: res.actualModel,
      fellBack: res.fellBack,
    });
    return {
      grade: { ...graded, verdict: graded.passed ? 'PASS' : 'FAIL' },
      model: res.actualModel,
      provider: res.provider,
      fellBack: res.fellBack,
    };
  } catch (error) {
    const detail = sanitizePreview(error instanceof Error ? error.message : String(error));
    return {
      grade: {
        caseId: testCase.id,
        dimension: testCase.dimension,
        split: testCase.split ?? 'dev',
        verdict: 'INFRA_ERROR',
        passed: false,
        recallAtK: 0,
        mrr: 0,
        retrievalPassed: false,
        answerPassed: false,
        actualModel: options.fallbackModel ?? options.explicitModel ?? DEFAULT_CLI_MODEL,
        fellBack: false,
        reasons: [`infra_error: ${detail}`],
      },
      model: options.fallbackModel ?? options.explicitModel ?? DEFAULT_CLI_MODEL,
      provider: 'error',
      fellBack: false,
    };
  }
}

async function askModel(
  explicitModel: string | undefined,
  prompt: string,
): Promise<{ model: string; provider: string; answer: string }> {
  const requestedModel = explicitModel ?? process.env.CAIRN_EVAL_MODEL;
  if (requestedModel && isDoubaoModelSpec(requestedModel)) {
    const res = await runDoubaoPrompt({ modelSpec: requestedModel, prompt, timeoutMs: 120_000 });
    return { model: requestedModel, provider: 'doubao-cli', answer: res.text.trim() };
  }
  if (requestedModel && isClaudeModelSpec(requestedModel)) {
    const res = await runClaudePrompt({ modelSpec: requestedModel, prompt, timeoutMs: 120_000 });
    return { model: requestedModel, provider: 'claude-cli', answer: res.text.trim() };
  }
  const normalizedOverride = requestedModel?.startsWith('google/')
    ? requestedModel.slice('google/'.length)
    : requestedModel;
  const httpTargets = resolveEvalHttpTargets(normalizedOverride);
  if (httpTargets.length > 0) {
    const result = await askHttpTargetsWithFallback(httpTargets, prompt, {
      preferredProvider,
    });
    preferredProvider = result.provider;
    return result;
  }
  const model = requestedModel ?? DEFAULT_CLI_MODEL;
  const { stdout } = await execFileAsync(
    process.env.OPENCODE_BIN ?? 'opencode',
    ['run', '-m', model, prompt],
    { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  return { model, provider: 'opencode-cli', answer: stdout.trim() };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let explicitModel: string | undefined;
  let fallbackModel: string | null =
    process.env.CAIRN_EVAL_FALLBACK_MODEL ?? DEFAULT_FALLBACK_MODEL;
  let dimension: MemoryDimension | null = null;
  let split: MemorySplit | 'all' = 'all';
  let outPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) explicitModel = args[++i];
    else if (args[i] === '--fallback-model' && args[i + 1]) {
      const next = args[++i] ?? '';
      fallbackModel = next === 'none' || next === '' ? null : next;
    } else if (args[i] === '--dimension' && args[i + 1]) {
      dimension = (args[++i] as MemoryDimension) ?? null;
    } else if (args[i] === '--split' && args[i + 1]) {
      const raw = args[++i];
      if (raw === 'dev' || raw === 'holdout' || raw === 'all') split = raw;
      else throw new Error(`Invalid --split value: ${String(raw)}`);
    } else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
  }
  const selected = loadMemoryCases({ split, dimension });
  const candidateModel = explicitModel ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_CLI_MODEL;
  const httpTarget =
    isDoubaoModelSpec(candidateModel) || isClaudeModelSpec(candidateModel)
      ? null
      : resolveEvalHttpTarget(explicitModel);
  let resolvedModel = httpTarget?.model ?? candidateModel;
  let resolvedProvider =
    httpTarget?.provider ??
    (isDoubaoModelSpec(resolvedModel)
      ? 'doubao-cli'
      : isClaudeModelSpec(resolvedModel)
        ? 'claude-cli'
        : 'opencode-cli');
  let fallbackCount = 0;
  let infraErrorCount = 0;
  const grades = [];
  for (let i = 0; i < selected.length; i += 1) {
    const testCase = selected[i];
    if (!testCase) continue;
    const retrieved = isReadDimension(testCase.dimension) ? retrieveTopMemories(testCase, 5) : [];
    const outcome = await runMemoryCaseSafe({
      testCase,
      retrieved,
      explicitModel,
      fallbackModel,
    });
    if (outcome.fellBack) fallbackCount += 1;
    if (outcome.grade.verdict === 'INFRA_ERROR') {
      infraErrorCount += 1;
    } else {
      resolvedModel = outcome.model;
      resolvedProvider = outcome.provider;
    }
    process.stderr.write(
      `[eval/memory] ${i + 1}/${selected.length} ${testCase.id} ${outcome.grade.verdict} via ${outcome.provider} (${outcome.model}${outcome.fellBack ? ', fallback' : ''})\n`,
    );
    grades.push(outcome.grade);
  }
  const summary = {
    model: resolvedModel,
    fallbackModel,
    fallbackCount,
    infraErrorCount,
    provider: resolvedProvider,
    ...summarizeMemorySuite(grades),
  };
  if (outPath !== null) {
    writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
