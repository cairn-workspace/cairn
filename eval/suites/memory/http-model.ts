import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runEvalAcpScratchPrompt } from '../../harness/acp-coordinator.js';
import { isClaudeModelSpec, isDoubaoModelSpec, runClaudePrompt } from '../../harness/cli-model.js';

const execFileAsync = promisify(execFile);
export const DEFAULT_FALLBACK_MODEL = 'doubao/person-deepseek-v4-1-flash-261017';
export const DEFAULT_RETRY_DELAY_MS = 2_000;
export const DEFAULT_CLI_MODEL = 'google/gemini-3.5-flash';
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

export function sanitizeErrorPreview(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, ERROR_PREVIEW_MAX_CHARS);
}

function isFailoverStatus(status: number): boolean {
  return FAILOVER_HTTP_STATUSES.has(status) || (status >= 500 && status <= 599);
}

function normalizeChatCompletionsUrl(rawBase: string): string {
  const trimmed = rawBase.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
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

interface ChatCompletionPayload {
  choices?: Array<{
    message?: { content?: string | Array<{ type?: string; text?: string }> };
  }>;
}

export async function askOpenAiCompatible(
  target: EvalHttpTarget,
  prompt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let rawText = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetchImpl(target.endpoint, {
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
    if (response.status === 200 && rawText.trim().length === 0 && attempt === 0) continue;
    if (!response.ok) {
      throw new EvalHttpError(
        `eval HTTP provider ${target.provider} failed (${response.status}): ${sanitizeErrorPreview(rawText)}`,
        isFailoverStatus(response.status),
      );
    }
    let payload: ChatCompletionPayload;
    try {
      payload = JSON.parse(rawText) as ChatCompletionPayload;
    } catch {
      throw new EvalHttpError(
        `eval HTTP provider ${target.provider} returned non-JSON (${response.status}): ${sanitizeErrorPreview(rawText)}`,
        true,
      );
    }
    const rawContent = payload?.choices?.[0]?.message?.content;
    const text =
      typeof rawContent === 'string'
        ? rawContent.trim()
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) => (typeof part.text === 'string' ? part.text : ''))
              .join('')
              .trim()
          : '';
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

export async function askHttpTargetsWithFallback(
  targets: readonly EvalHttpTarget[],
  prompt: string,
  options: AskHttpFallbackOptions = {},
): Promise<{ model: string; provider: EvalHttpTarget['provider']; answer: string }> {
  const pref = options.preferredProvider ?? null;
  const idx = pref === null ? -1 : targets.findIndex((t) => t.provider === pref);
  const ordered =
    idx > 0 && targets[idx]
      ? [targets[idx], ...targets.slice(0, idx), ...targets.slice(idx + 1)]
      : [...targets];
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
      const reason = sanitizeErrorPreview(error instanceof Error ? error.message : String(error));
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

export async function askModel(
  explicitModel: string | undefined,
  prompt: string,
): Promise<{ model: string; provider: string; answer: string }> {
  const requestedModel = explicitModel ?? process.env.CAIRN_EVAL_MODEL;
  if (requestedModel && isDoubaoModelSpec(requestedModel)) {
    const res = await runEvalAcpScratchPrompt({
      modelSpec: requestedModel,
      prompt,
      timeoutMs: 120_000,
    });
    return { model: requestedModel, provider: 'oar-acp', answer: res.text.trim() };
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
    const result = await askHttpTargetsWithFallback(httpTargets, prompt, { preferredProvider });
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
