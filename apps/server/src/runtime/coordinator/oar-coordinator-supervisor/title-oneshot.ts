import type { RawEvent } from '@cairn/oar-runtime';
import { accountVendorOfHarnessRuntime, parseStoredCapabilities } from '@cairn/shared';
import { sql } from 'drizzle-orm';
import { upsertTokenUsageWithCost } from '../../../accounts/providers/token-usage-cost.js';
import { chiefTurnUsage } from '../../../db/schema.js';
import { nowMs } from '../../../lib/ids.js';
import { isRunnerVendorAccountUsable } from '../../../machines/runner-account-eligibility.js';
import { uncachedTokenTotals } from '../../../runtime/oar/oar-token-totals.js';
import { localMachineRow } from '../coordinator-account.js';
import { openCoordinatorOarSession } from '../oar-coordinator-runtime.js';
import type { ManagedThreadSession, SupervisorState } from './types.js';

const DEFAULT_TITLE_REFINE_TIMEOUT_MS = 15_000;

type TitleRefineState = Pick<
  SupervisorState,
  'registry' | 'lifecycleStore' | 'scratchSessions' | 'disposingAll'
> & {
  readonly deps: Pick<SupervisorState['deps'], 'db' | 'store'>;
};

type TitleRefineTarget = Pick<
  ManagedThreadSession,
  | 'teamId'
  | 'threadId'
  | 'runtime'
  | 'cwd'
  | 'model'
  | 'effort'
  | 'env'
  | 'accountId'
  | 'accountEnv'
>;

function canUseAccountForTitle(state: TitleRefineState, managed: TitleRefineTarget): boolean {
  const vendor = accountVendorOfHarnessRuntime(managed.runtime);
  if (vendor === null || managed.accountId === undefined) return true;
  const machineRow = localMachineRow(state.deps.db, managed.teamId, vendor);
  const accounts = parseStoredCapabilities(machineRow?.capabilities)?.accounts?.[vendor]?.accounts;
  const matched = accounts?.find((entry) => entry.id === managed.accountId);
  return (
    matched === undefined ||
    isRunnerVendorAccountUsable(matched, nowMs(), { vendor, model: managed.model })
  );
}

function recordTitleUsage(
  state: TitleRefineState,
  managed: TitleRefineTarget,
  sessionId: string,
  tokens: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  },
): void {
  const totals = uncachedTokenTotals({
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead ?? 0,
    cacheWrite: tokens.cacheWrite ?? 0,
  });
  const delta = {
    input: Math.max(0, totals.input),
    output: Math.max(0, totals.output),
    cacheRead: Math.max(0, totals.cacheRead),
    cacheWrite: Math.max(0, totals.cacheWrite),
  };
  if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) return;

  const model = managed.model ?? managed.runtime;
  const accountId = managed.accountId ?? '';
  const ts = nowMs();
  upsertTokenUsageWithCost(state.deps.db, {
    buildId: managed.threadId,
    teamId: managed.teamId,
    model,
    accountId,
    delta,
  });
  state.deps.db
    .insert(chiefTurnUsage)
    .values({
      stepId: `${sessionId}:task-title`,
      threadId: managed.threadId,
      model,
      accountId,
      ...delta,
      cacheWrite1h: 0,
      ttftMs: null,
      contextTokens: null,
      contextWindow: null,
      compactAt: null,
      createdAt: ts,
      firstReportAt: ts,
    })
    .onConflictDoUpdate({
      target: [chiefTurnUsage.stepId, chiefTurnUsage.model, chiefTurnUsage.accountId],
      set: {
        input: sql`${chiefTurnUsage.input} + ${delta.input}`,
        output: sql`${chiefTurnUsage.output} + ${delta.output}`,
        cacheRead: sql`${chiefTurnUsage.cacheRead} + ${delta.cacheRead}`,
        cacheWrite: sql`${chiefTurnUsage.cacheWrite} + ${delta.cacheWrite}`,
        createdAt: ts,
      },
    })
    .run();
}

/**
 * Run a single tool-free, cancellable one-shot title refinement on the Coordinator's own model.
 *
 * Intentionally omits `parentChiefThreadId` (so `loadCoordinatorRecords` never picks this
 * ephemeral session ahead of the live Coordinator stream) and passes `mcpServers: []` (no tool
 * bridges spawned). Guarantees immediate `live.dispose()` on completion, abort, or timeout.
 */
export async function runManagedTitleRefine(
  state: TitleRefineState,
  managed: TitleRefineTarget,
  requestText: string,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<string | null> {
  if (state.disposingAll || options?.signal?.aborted) return null;
  if (!canUseAccountForTitle(state, managed)) return null;

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TITLE_REFINE_TIMEOUT_MS;
  const { session } = await state.deps.store.createSessionIfAbsent({
    teamId: managed.teamId,
    kind: 'coordinator',
    runtime: managed.runtime,
    dispatchClientMessageId: `task-title:${managed.threadId}:${nowMs()}`,
  });

  let reply = '';
  let finish: ((answer: string | null) => void) | null = null;
  const handleEvent = (record: RawEvent): void => {
    if (record.kind !== 'frame' || record.agentPath.length > 0) return;
    for (const event of record.body.events) {
      if (event.kind === 'text_delta') reply += event.text;
      else if (event.kind === 'tool_call_started') reply = '';
      else if (event.kind === 'usage' && event.usage.tokens !== undefined) {
        recordTitleUsage(state, managed, session.id, event.usage.tokens);
      } else if (event.kind === 'turn_ended') {
        finish?.(event.outcome.kind === 'completed' ? reply.trim() : null);
      }
    }
  };

  const live = await openCoordinatorOarSession({
    sessionId: session.id,
    runtime: managed.runtime,
    registry: state.registry,
    store: state.deps.store,
    lifecycleStore: state.lifecycleStore,
    cwd: managed.cwd,
    ...(managed.model !== undefined ? { model: managed.model } : {}),
    ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
    ...(managed.env !== undefined ? { env: managed.env } : {}),
    ...(managed.accountEnv !== undefined ? { accountEnv: managed.accountEnv } : {}),
    mcpServers: [],
    forceFreshNativeSession: true,
    onRawEvent: handleEvent,
    onProviderFailure: () => finish?.(null),
  });

  let closed: Promise<void> | null = null;
  const handle = {
    close() {
      closed ??= (async () => {
        state.scratchSessions.delete(handle);
        finish?.(null);
        await live.dispose().catch(() => {});
      })();
      return closed;
    },
  };
  state.scratchSessions.add(handle);

  if (state.disposingAll || options?.signal?.aborted) {
    await handle.close();
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const abortHandler = () => finish?.(null);
  options?.signal?.addEventListener('abort', abortHandler, { once: true });

  try {
    const answer = new Promise<string | null>((resolve) => {
      finish = resolve;
      timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([
      live.prompt(requestText).catch(() => ({ kind: 'rejected' as const })),
      answer.then(() => null),
    ]);
    if (outcome === null || outcome.kind === 'rejected') return null;
    return await answer;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options?.signal?.removeEventListener('abort', abortHandler);
    finish = null;
    await handle.close();
  }
}
