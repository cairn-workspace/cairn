import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import { gradeMemoryCase, summarizeMemorySuite } from './grader.js';
import { expandCaseEntriesWithDistractors } from './haystack.js';
import { type MemoryEntrySeed, type MemoryEvalCase, memoryEvalSuiteSchema } from './schema.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_MODEL = 'opencode-go/iceman-contributor-free';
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
  const httpTargets = resolveEvalHttpTargets(explicitModel);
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
  let dimension: string | null = null;
  let split: string | null = null;
  let outPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) explicitModel = args[++i];
    else if (args[i] === '--dimension' && args[i + 1]) dimension = args[++i] ?? null;
    else if (args[i] === '--split' && args[i + 1]) split = args[++i] ?? null;
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
  }
  const suite = memoryEvalSuiteSchema.parse(
    JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
  );
  const selected = suite.cases.filter(
    (c) =>
      (dimension === null || c.dimension === dimension) &&
      (split === null || split === 'all' || c.split === split),
  );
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
  const grades = [];
  for (let i = 0; i < selected.length; i += 1) {
    const testCase = selected[i];
    if (!testCase) continue;
    const retrieved = retrieveTopMemories(testCase, 5);
    const context = retrieved.map((r) => `[${r.timestamp}] (${r.id}) ${r.text}`).join('\n');
    const prompt = [
      'You are evaluating memory recall. Answer concisely using ONLY the memory entries below.',
      'If a newer timestamp updates an older fact, use ONLY the newer fact and do not repeat the retired value.',
      'If the answer is not in the memory entries, clearly say you do not have that record.',
      '',
      'Memory entries:',
      context,
      '',
      `Question: ${testCase.query}`,
    ].join('\n');
    const res = await askModel(explicitModel, prompt);
    resolvedModel = res.model;
    resolvedProvider = res.provider;
    process.stderr.write(
      `[eval/memory] ${i + 1}/${selected.length} ${testCase.id} via ${res.provider} (${res.model})\n`,
    );
    grades.push(
      gradeMemoryCase(testCase, {
        retrievedIds: retrieved.map((r) => r.id),
        answer: res.answer,
      }),
    );
  }
  const summary = {
    model: resolvedModel,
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
