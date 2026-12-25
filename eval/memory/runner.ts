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
import { isClaudeModelSpec, runClaudePrompt } from '../harness/cli-model.js';
import { gradeMemoryCase, summarizeMemorySuite } from './grader.js';
import { type MemoryEntrySeed, type MemoryEvalCase, memoryEvalSuiteSchema } from './schema.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_MODEL = 'opencode-go/iceman-contributor-free';
const DEFAULT_GITHUB_MODELS_ENDPOINT = 'https://models.github.ai/inference/chat/completions';
const DEFAULT_GITHUB_MODELS_MODEL = 'openai/gpt-4o-mini';
const DEFAULT_OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_OPENROUTER_MODEL = 'openai/gpt-4o-mini';
const DEFAULT_GOOGLE_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const DEFAULT_GOOGLE_MODEL = 'gemini-2.5-flash';
const DEFAULT_OPENCODE_ENDPOINT = 'https://opencode.ai/zen/v1/chat/completions';
const DEFAULT_OPENCODE_MODEL = 'deepseek-v4.1-flash-free';
const EVAL_TEAM_ID = 'eval-memory-team';

export interface EvalHttpTarget {
  endpoint: string;
  apiKey: string;
  model: string;
  provider: 'custom' | 'github-models' | 'opencode' | 'openrouter' | 'google';
}

function normalizeChatCompletionsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function resolveEvalHttpTarget(
  explicitModel?: string,
  env: NodeJS.ProcessEnv = process.env,
): EvalHttpTarget | null {
  const modelOverride = explicitModel?.trim() || env.CAIRN_EVAL_MODEL?.trim() || undefined;
  const customBase = env.CAIRN_EVAL_API_BASE?.trim();
  const customKey = env.CAIRN_EVAL_API_KEY?.trim();
  if (customBase && customKey) {
    return {
      endpoint: normalizeChatCompletionsUrl(customBase),
      apiKey: customKey,
      model: modelOverride ?? DEFAULT_GITHUB_MODELS_MODEL,
      provider: 'custom',
    };
  }
  const opencodeKey = env.OPENCODE_API_KEY?.trim();
  if (opencodeKey) {
    return {
      endpoint: DEFAULT_OPENCODE_ENDPOINT,
      apiKey: opencodeKey,
      model: modelOverride ?? DEFAULT_OPENCODE_MODEL,
      provider: 'opencode',
    };
  }
  const openrouterKey = env.OPENROUTER_API_KEY?.trim();
  if (openrouterKey) {
    return {
      endpoint: DEFAULT_OPENROUTER_ENDPOINT,
      apiKey: openrouterKey,
      model: modelOverride ?? DEFAULT_OPENROUTER_MODEL,
      provider: 'openrouter',
    };
  }
  const googleKey = env.GOOGLE_API_KEY?.trim();
  if (googleKey) {
    return {
      endpoint: DEFAULT_GOOGLE_ENDPOINT,
      apiKey: googleKey,
      model: modelOverride ?? DEFAULT_GOOGLE_MODEL,
      provider: 'google',
    };
  }
  const githubToken = env.GITHUB_TOKEN?.trim();
  if (env.CAIRN_EVAL_USE_GITHUB_MODELS === '1' && githubToken) {
    return {
      endpoint: DEFAULT_GITHUB_MODELS_ENDPOINT,
      apiKey: githubToken,
      model: modelOverride ?? DEFAULT_GITHUB_MODELS_MODEL,
      provider: 'github-models',
    };
  }
  return null;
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
    const sortedEntries = [...testCase.entries].sort((a, b) => {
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
  const response = await fetchImpl(target.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: target.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `eval HTTP provider ${target.provider} failed (${response.status}): ${body.slice(0, 400)}`,
    );
  }
  const payload = (await response.json()) as ChatCompletionPayload;
  const rawContent = payload.choices?.[0]?.message?.content;
  if (typeof rawContent === 'string') return rawContent.trim();
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  throw new Error(`eval HTTP provider ${target.provider} returned empty completion`);
}

async function askModel(
  explicitModel: string | undefined,
  prompt: string,
): Promise<{ model: string; answer: string }> {
  const httpTarget = resolveEvalHttpTarget(explicitModel);
  if (httpTarget !== null) {
    return {
      model: httpTarget.model,
      answer: await askOpenAiCompatible(httpTarget, prompt),
    };
  }
  const model = explicitModel ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_CLI_MODEL;
  if (isClaudeModelSpec(model)) {
    const res = await runClaudePrompt({ modelSpec: model, prompt, timeoutMs: 120_000 });
    return { model, answer: res.text.trim() };
  }
  const { stdout } = await execFileAsync(
    process.env.OPENCODE_BIN ?? 'opencode',
    ['run', '-m', model, prompt],
    { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  return { model, answer: stdout.trim() };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let explicitModel: string | undefined;
  let dimension: string | null = null;
  let outPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) explicitModel = args[++i];
    else if (args[i] === '--dimension' && args[i + 1]) dimension = args[++i] ?? null;
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
  }
  const suite = memoryEvalSuiteSchema.parse(
    JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
  );
  const selected =
    dimension === null ? suite.cases : suite.cases.filter((c) => c.dimension === dimension);
  const httpTarget = resolveEvalHttpTarget(explicitModel);
  let resolvedModel =
    httpTarget?.model ?? explicitModel ?? process.env.CAIRN_EVAL_MODEL ?? DEFAULT_CLI_MODEL;
  const grades = [];
  for (const testCase of selected) {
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
    grades.push(
      gradeMemoryCase(testCase, {
        retrievedIds: retrieved.map((r) => r.id),
        answer: res.answer,
      }),
    );
  }
  const summary = {
    model: resolvedModel,
    provider:
      httpTarget?.provider ?? (isClaudeModelSpec(resolvedModel) ? 'claude-cli' : 'opencode-cli'),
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
