import type { LiveCoordinatorSession } from '../oar-coordinator-runtime.js';

export const DEFAULT_BUSY_PROMPT_RETRY_BUDGET_MS = 10_000;
export const DEFAULT_BUSY_PROMPT_RETRY_DELAY_MS = 50;
export const DEFAULT_BUSY_PROMPT_RETRY_MAX_DELAY_MS = 250;

export type PromptOutcome = Awaited<ReturnType<LiveCoordinatorSession['prompt']>>;

export interface BusyPromptRetryOptions {
  readonly signal?: AbortSignal;
  readonly budgetMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function promptWaitingForRuntimeIdle(
  live: Pick<LiveCoordinatorSession, 'prompt' | 'waitForIdle'>,
  text: string,
  options: BusyPromptRetryOptions = {},
): Promise<PromptOutcome> {
  const budgetMs = Math.max(0, options.budgetMs ?? DEFAULT_BUSY_PROMPT_RETRY_BUDGET_MS);
  const initialDelayMs = Math.max(1, options.initialDelayMs ?? DEFAULT_BUSY_PROMPT_RETRY_DELAY_MS);
  const maxDelayMs = Math.max(
    initialDelayMs,
    options.maxDelayMs ?? DEFAULT_BUSY_PROMPT_RETRY_MAX_DELAY_MS,
  );
  let outcome = await live.prompt(text);
  if (outcome.kind !== 'rejected' || outcome.code !== 'busy' || budgetMs === 0) {
    return outcome;
  }
  const deadline = Date.now() + budgetMs;
  let delayMs = initialDelayMs;
  while (outcome.kind === 'rejected' && outcome.code === 'busy') {
    if (options.signal?.aborted) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await live.waitForIdle().catch(() => undefined);
    if (options.signal?.aborted) break;
    const stillActive = await waitAbortable(Math.min(delayMs, remaining), options.signal);
    if (!stillActive) break;
    delayMs = Math.min(maxDelayMs, delayMs * 2);
    outcome = await live.prompt(text);
  }
  return outcome;
}
