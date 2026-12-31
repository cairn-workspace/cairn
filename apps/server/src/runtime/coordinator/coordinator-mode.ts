import {
  type PromptCacheAuditEntry,
  type PromptCacheAuditSummary,
  summarizePromptCacheAudit,
} from '@cairn/shared/prompt-cache-audit';
import { and, eq } from 'drizzle-orm';
import {
  catalogContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  stepModelContextWindow,
} from '../../accounts/providers/provider-catalog.js';
import type { Db } from '../../db/client.js';
import { provider } from '../../db/schema.js';

export { DEFAULT_CONTEXT_WINDOW };

let wakeThread: (threadId: string) => void = () => {};
let prewarmThreadHook: (threadId: string) => void = () => {};
let modelChangeHook: (threadId: string) => () => void = () => () => {};
let readCacheAudit: (threadId?: string) => {
  summary: PromptCacheAuditSummary;
  recent: PromptCacheAuditEntry[];
} = () => ({ summary: summarizePromptCacheAudit([]), recent: [] });

export function setCoordinatorCacheAudit(
  reader: (threadId?: string) => {
    summary: PromptCacheAuditSummary;
    recent: PromptCacheAuditEntry[];
  },
): void {
  readCacheAudit = reader;
}

export function coordinatorCacheAuditSnapshot(threadId?: string): {
  summary: PromptCacheAuditSummary;
  recent: PromptCacheAuditEntry[];
} {
  return readCacheAudit(threadId);
}

export function setCoordinatorWake(wake: (threadId: string) => void): void {
  wakeThread = wake;
}

export function wakeCoordinator(threadId: string): void {
  wakeThread(threadId);
}

export function setCoordinatorModelChange(hook: (threadId: string) => () => void): void {
  modelChangeHook = hook;
}

export function coordinatorModelChanging(threadId: string): () => void {
  return modelChangeHook(threadId);
}

export function setCoordinatorPrewarm(prewarm: (threadId: string) => void): void {
  prewarmThreadHook = prewarm;
}

export function prewarmCoordinator(threadId: string): void {
  prewarmThreadHook(threadId);
}

export function contextWindowOf(
  db: Db,
  teamId: string,
  usageModel: string,
  providers?: readonly Pick<
    typeof provider.$inferSelect,
    'providerId' | 'baseUrl' | 'api' | 'models'
  >[],
): number {
  const slash = usageModel.indexOf('/');
  if (slash <= 0) return DEFAULT_CONTEXT_WINDOW;
  const providerId = usageModel.slice(0, slash);
  const modelId = usageModel.slice(slash + 1);
  const providerRow =
    providers !== undefined
      ? providers.find((row) => row.providerId === providerId)
      : db
          .select({
            providerId: provider.providerId,
            baseUrl: provider.baseUrl,
            api: provider.api,
            models: provider.models,
          })
          .from(provider)
          .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
          .get();
  return (
    (providerRow === undefined ? undefined : stepModelContextWindow(providerRow, modelId)) ??
    catalogContextWindow(providerId, modelId)
  );
}
