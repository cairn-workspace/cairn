import {
  accountVendorOfHarnessRuntime,
  cacheTtlMsFor,
  parseStoredCapabilities,
  resolveCacheRetentionTier,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chiefThread } from '../../../db/schema.js';
import { HttpError, notFound } from '../../../lib/errors.js';
import { nowMs } from '../../../lib/ids.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../../../prompts/coordinator.js';
import { recordCompactionMarker } from '../../conversations/compaction-state.js';
import {
  scheduleCompactionSummary,
  summarizeUpToNow,
} from '../../conversations/compaction-summary.js';
import { armRoleIdlePreTtlCompaction } from '../../conversations/compaction-window.js';
import { decideRoleCompactionRoute } from '../../conversations/role-compaction.js';
import type {
  ShadowCompactionSlot,
  WrittenSummary,
} from '../../conversations/shadow-compaction.js';
import {
  abortShadowCompactionSlot,
  DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS,
  runWithShadowTimeout,
  type ShadowCompactionInspection,
} from '../../conversations/shadow-compaction.js';
import { isRunnerVendorAccountUsable } from '../../machines/runner-account-eligibility.js';
import {
  clearSessionMemoryPrefix,
  promoteSessionMemoryPrefix,
  resetSessionMemoryDelivered,
} from '../../memory/memory-prefix-cache.js';
import { localMachineRow } from '../coordinator-account.js';
import { shouldForceCoordinatorCompactionHandoff } from '../coordinator-compaction-routing.js';
import { carryHarnessSessions } from '../left-harness-sessions.js';
import type { LiveCoordinatorSession } from '../oar-coordinator-runtime.js';
import { recordNativeSessionAccount } from '../thread-account.js';
import {
  buildColdStartHandoff,
  freezeMemoryPrefix,
  systemPreambleOf,
  withHandoff,
} from './prompts.js';
import {
  openScratchSession,
  type ScratchSession,
  summarizeWithOwnModel,
} from './scratch-session.js';
import {
  clearBackgroundCompactionTimer,
  clearIdleCompactionTimer,
  openFreshManagedLiveSession,
  oweHandoff,
  reopenFreshSession,
  resolveFreshSessionCredentials,
} from './session-lifecycle.js';
import type {
  CoordinatorCompactionRecord,
  ManagedThreadSession,
  SupervisorState,
} from './types.js';

export function scheduleBackgroundCompaction(
  state: SupervisorState,
  managed: ManagedThreadSession,
): void {
  clearBackgroundCompactionTimer(state, managed);
  const timer = setTimeout(() => {
    managed.backgroundCompactTimer = null;
    if (
      state.threads.get(managed.threadId) !== managed ||
      (!managed.shadowCompactDue && !managed.compactDue) ||
      managed.shadowCompaction !== null
    ) {
      return;
    }
    managed.shadowCompactDue = false;
    managed.compactDue = false;
    startShadowCompaction(state, managed, 'context_threshold');
  }, 0);
  timer.unref?.();
  managed.backgroundCompactTimer = timer;
}

export function resolveModelCacheTtlMs(
  state: SupervisorState,
  managed: ManagedThreadSession,
): number | null {
  const model = managed.model ?? managed.runtime;
  const slash = model.indexOf('/');
  const providerId = slash > 0 ? model.slice(0, slash) : '';
  const api = providerId.startsWith('anthropic') ? 'anthropic-messages' : undefined;
  return cacheTtlMsFor(resolveCacheRetentionTier(state.deps.env), model, {
    total: managed.lastTurnCacheWrite ?? 0,
    oneHour: managed.lastTurnCacheWrite1h ?? 0,
    ...(api !== undefined ? { api } : {}),
  });
}

export function schedulePreTtlIdleCompaction(
  state: SupervisorState,
  managed: ManagedThreadSession,
): void {
  clearIdleCompactionTimer(state, managed);
  const armed = armRoleIdlePreTtlCompaction({
    role: 'coordinator',
    ttlMs: resolveModelCacheTtlMs(state, managed),
    contextTokens: managed.lastContextTokens,
    cacheRead: managed.lastTurnCacheRead,
    ...(state.deps.preTtlIdleLeadMs !== undefined ? { leadMs: state.deps.preTtlIdleLeadMs } : {}),
    ...(state.deps.preTtlIdleDelayOverrideMs !== undefined
      ? { delayOverrideMs: state.deps.preTtlIdleDelayOverrideMs }
      : {}),
    isStillIdle: () => {
      managed.idleCompactTimer = null;
      return (
        state.threads.get(managed.threadId) === managed &&
        managed.inFlight === null &&
        !managed.processingQueue &&
        managed.queue.length === 0
      );
    },
    onFire: () => {
      void compactThread(state, managed.threadId, 'idle_pre_ttl').catch((error: unknown) => {
        state.deps.logger?.warn(
          {
            event: 'oar_coordinator_idle_pre_ttl_compaction_failed',
            threadId: managed.threadId,
            error,
          },
          'Wave 3 pre-TTL idle compaction failed; continuing on the current session',
        );
      });
    },
  });
  managed.idleCompactTimer = armed.timer;
}

export function shadowCompactionState(
  state: SupervisorState,
  threadId: string,
): ShadowCompactionInspection | null {
  const managed = state.threads.get(threadId);
  if (!managed) return null;
  const slot = managed.shadowCompaction;
  return {
    state: slot === null ? 'idle' : slot.state,
    incrementalTurns: slot === null ? 0 : slot.incrementalTurns.length,
    processingQueue: managed.processingQueue,
  };
}

export function applyReadyShadowSwap(
  state: SupervisorState,
  managed: ManagedThreadSession,
): boolean {
  const slot = managed.shadowCompaction;
  if (slot === null || slot.state !== 'ready' || slot.prepared === null) {
    return false;
  }
  if (state.threads.get(managed.threadId) !== managed || managed.inFlight !== null) {
    return false;
  }
  const prepared = slot.prepared;
  const oldLive = managed.live;
  state.deps.store.replaceDispatchedSession(managed.sessionId, prepared.live.sessionId);
  carryHarnessSessions(state.deps.store, managed.sessionId, prepared.live.sessionId);
  recordNativeSessionAccount(state.deps.store, prepared.live.sessionId, prepared.accountId);
  managed.live = prepared.live;
  managed.sessionId = prepared.live.sessionId;
  managed.pendingSystemPreamble = prepared.pendingSystemPreamble;
  managed.credentialFingerprint = prepared.credentialFingerprint;
  if (prepared.accountId !== undefined) managed.accountId = prepared.accountId;
  if (prepared.accountEnv !== undefined) managed.accountEnv = prepared.accountEnv;
  if (prepared.env !== undefined) managed.env = prepared.env;
  managed.compactDue = false;
  managed.shadowCompactDue = false;
  managed.lastContextTokens = undefined;
  managed.lastTurnCacheRead = 0;
  managed.lastTurnCacheWrite = 0;
  managed.lastTurnCacheWrite1h = 0;
  oweHandoff(state, managed);
  managed.pendingShadowIncrementalTurns = [...slot.incrementalTurns];
  managed.shadowCompaction = null;
  if (prepared.memoryPrefixKey !== undefined) {
    promoteSessionMemoryPrefix(prepared.memoryPrefixKey, managed.threadId, state.deps.db);
  }
  const ts = nowMs();
  state.deps.db
    .update(chiefThread)
    .set({ sessionId: managed.sessionId, sessionOpenedAt: ts, updatedAt: ts })
    .where(eq(chiefThread.id, managed.threadId))
    .run();
  recordCompactionAndSchedule(state, managed, slot.trigger, prepared.written);
  noteCompaction(state, managed, {
    route: prepared.route,
    trigger: slot.trigger,
    flush: prepared.flush,
  });
  void oldLive.dispose().catch((error: unknown) => {
    state.deps.logger?.warn?.(
      { event: 'oar_coordinator_shadow_dispose_old_failed', threadId: managed.threadId, error },
      'Failed to dispose previous coordinator session after shadow compaction swap',
    );
  });
  return true;
}

export function startShadowCompaction(
  state: SupervisorState,
  managed: ManagedThreadSession,
  trigger: 'context_threshold' | 'idle_pre_ttl',
): void {
  if (state.threads.get(managed.threadId) !== managed) return;
  if (managed.shadowCompaction !== null) return;
  const abortController = new AbortController();
  const timeoutMs = state.deps.shadowCompactionTimeoutMs ?? DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS;
  const slot: ShadowCompactionSlot<LiveCoordinatorSession> = {
    state: 'preparing',
    trigger,
    startedAt: nowMs(),
    incrementalTurns: [],
    abortController,
    promise: Promise.resolve(),
    prepared: null,
  };
  managed.shadowCompaction = slot;

  const run = async (): Promise<void> => {
    const scratchRef: { current: ScratchSession | null } = { current: null };
    const prewarmedLiveRef: { current: LiveCoordinatorSession | null } = { current: null };
    let shadowMemoryPrefixKey: string | null = null;
    try {
      const prepared = await runWithShadowTimeout(
        (async () => {
          scratchRef.current = await openScratchSession(state, managed, 'shadow-flush');
          const scratch = scratchRef.current;
          if (abortController.signal.aborted) {
            await scratch.close();
            throw new Error('shadow compaction aborted');
          }
          const written = await summarizeUpToNow(
            {
              db: state.deps.db,
              logger: state.deps.logger,
              summarize: (prompt) => scratch.ask(prompt),
            },
            managed,
          );
          const flushResult = await flushMemory(
            state,
            managed,
            scratch,
            written === null
              ? buildColdStartHandoff(state.deps.db, managed.teamId, managed.threadId)
              : null,
          );
          await scratch.close();
          scratchRef.current = null;

          if (abortController.signal.aborted || state.threads.get(managed.threadId) !== managed) {
            throw new Error('shadow compaction aborted');
          }

          managed.shadowEpochSeq += 1;
          const shadowEpoch = managed.shadowEpochSeq;
          const memoryPrefixKey = `${managed.threadId}:shadow:${shadowEpoch}`;
          shadowMemoryPrefixKey = memoryPrefixKey;
          clearSessionMemoryPrefix(memoryPrefixKey, state.deps.db);
          freezeMemoryPrefix(state, memoryPrefixKey, managed.teamId, managed.projectId);
          const appendSystemPrompt = await state.loadAppendSystemPrompt({
            teamId: managed.teamId,
            threadId: managed.threadId,
            projectId: managed.projectId,
            runtime: managed.runtime,
            cwd: managed.cwd,
          });
          const fresh = resolveFreshSessionCredentials(state, managed);
          const nextEnv = fresh.env;
          const nextAccountId = fresh.accountId;
          const nextAccountEnv = fresh.accountEnv;
          const nextCredentialFingerprint = fresh.credentialFingerprint;

          const shadowCreated = await state.deps.store.createSessionIfAbsent({
            teamId: managed.teamId,
            kind: 'coordinator',
            runtime: managed.runtime,
            parentChiefThreadId: managed.threadId,
            dispatchClientMessageId: `${managed.threadId}:shadow:${shadowEpoch}:${nowMs()}`,
          });
          prewarmedLiveRef.current = await openFreshManagedLiveSession(state, managed, {
            sessionId: shadowCreated.session.id,
            env: nextEnv,
            accountEnv: nextAccountEnv,
            appendSystemPrompt,
          });

          return {
            live: prewarmedLiveRef.current,
            pendingSystemPreamble: systemPreambleOf(prewarmedLiveRef.current, appendSystemPrompt),
            credentialFingerprint: nextCredentialFingerprint,
            ...(nextAccountId !== undefined ? { accountId: nextAccountId } : {}),
            ...(nextAccountEnv !== undefined ? { accountEnv: nextAccountEnv } : {}),
            ...(nextEnv !== undefined ? { env: nextEnv } : {}),
            flush: flushResult,
            ...(written !== null ? { written } : {}),
            route: 'handoff' as const,
            memoryPrefixKey,
            onDiscard: () => {
              clearSessionMemoryPrefix(memoryPrefixKey, state.deps.db);
            },
          };
        })(),
        timeoutMs,
        abortController.signal,
      );

      if (
        abortController.signal.aborted ||
        state.threads.get(managed.threadId) !== managed ||
        managed.shadowCompaction !== slot
      ) {
        prepared.onDiscard?.();
        shadowMemoryPrefixKey = null;
        await prepared.live.dispose().catch(() => {});
        return;
      }

      prewarmedLiveRef.current = null;
      shadowMemoryPrefixKey = null;
      slot.prepared = prepared;
      slot.state = 'ready';
      if (managed.inFlight === null && !managed.processingQueue) {
        applyReadyShadowSwap(state, managed);
      }
    } catch (error) {
      abortController.abort();
      if (shadowMemoryPrefixKey !== null) {
        clearSessionMemoryPrefix(shadowMemoryPrefixKey, state.deps.db);
        shadowMemoryPrefixKey = null;
      }
      await scratchRef.current?.close();
      if (prewarmedLiveRef.current !== null) {
        await prewarmedLiveRef.current.dispose().catch(() => {});
      }
      if (managed.shadowCompaction === slot) {
        managed.shadowCompaction = null;
      }
      state.deps.logger?.warn(
        {
          event: 'oar_coordinator_shadow_compaction_aborted',
          threadId: managed.threadId,
          trigger,
          error,
        },
        'shadow compaction aborted; main session continues unaffected',
      );
    }
  };

  slot.promise = run();
}

async function flushMemory(
  state: SupervisorState,
  managed: ManagedThreadSession,
  scratch: ScratchSession,
  handoff: string | null,
): Promise<'done' | 'failed'> {
  const answer = await scratch
    .ask(withHandoff(handoff, COORDINATOR_MEMORY_FLUSH_PROMPT))
    .catch((error: unknown) => {
      state.deps.logger?.warn(
        { event: 'oar_coordinator_shadow_memory_flush_failed', threadId: managed.threadId, error },
        'shadow MEMORY.md flush failed; continuing shadow session prewarm',
      );
      return null;
    });
  if (answer === null) return 'failed';
  const ts = nowMs();
  state.deps.db
    .update(chiefThread)
    .set({ memoryFlushedAt: ts, updatedAt: ts })
    .where(eq(chiefThread.id, managed.threadId))
    .run();
  return 'done';
}

function compactionRerouteDecision(
  state: SupervisorState,
  managed: ManagedThreadSession,
): { readonly forceHandoff: boolean; readonly currentExhausted: boolean } {
  const vendor = accountVendorOfHarnessRuntime(managed.runtime);
  if (vendor === null) return { forceHandoff: false, currentExhausted: false };
  const row = localMachineRow(state.deps.db, managed.teamId, vendor);
  const pool = parseStoredCapabilities(row?.capabilities)?.accounts?.[vendor];
  const now = nowMs();
  const scope = { vendor, model: managed.model };
  const current =
    managed.accountId === undefined
      ? undefined
      : pool?.accounts.find((entry) => entry.id === managed.accountId);
  const currentExhausted =
    current !== undefined && !isRunnerVendorAccountUsable(current, now, scope);
  const decision = shouldForceCoordinatorCompactionHandoff({
    pool,
    currentAccountId: managed.accountId,
    now,
    scope,
    manualPinnedAccountId: managed.manualPinnedAccountId,
  });
  return { forceHandoff: decision.forceHandoff, currentExhausted };
}

export async function compactAfterOverflow(
  state: SupervisorState,
  managed: ManagedThreadSession,
): Promise<CoordinatorCompactionRecord['route']> {
  abortShadowCompactionSlot(managed.shadowCompaction, (live) => live.dispose());
  managed.shadowCompaction = null;
  const reroute = compactionRerouteDecision(state, managed);
  if (
    !reroute.forceHandoff &&
    managed.live.harness.compaction.route === 'native' &&
    managed.live.compact
  ) {
    const outcome = await managed.live.compact().catch((error: unknown) => ({
      kind: 'failed',
      reason: String(error),
    }));
    if (outcome.kind !== 'completed') {
      state.deps.logger?.warn(
        { event: 'oar_coordinator_native_compact_failed', threadId: managed.threadId, outcome },
        'native compaction did not complete; continuing in a fresh session with a handoff',
      );
    }
    if (outcome.kind === 'completed') {
      managed.compactDue = false;
      resetSessionMemoryDelivered(managed.threadId, state.deps.db);
      noteCompaction(state, managed, {
        route: 'native',
        trigger: 'context_overflow',
        flush: 'skipped_overflow',
      });
      return 'native';
    }
  }
  await reopenFreshSession(state, managed, { dropStickiness: reroute.forceHandoff });
  recordCompactionAndSchedule(state, managed, 'context_overflow');
  noteCompaction(state, managed, {
    route: 'handoff',
    trigger: 'context_overflow',
    flush: 'skipped_overflow',
  });
  return 'handoff';
}

export function recordCompactionAndSchedule(
  state: SupervisorState,
  managed: ManagedThreadSession,
  reason: string,
  written?: WrittenSummary,
): void {
  const markerId = recordCompactionMarker(
    { db: state.deps.db, hub: state.deps.convHub },
    {
      threadId: managed.threadId,
      firstKept: `${managed.sessionId}:epoch-${managed.live.runEpoch}${written === undefined ? '' : `:${written.boundaryAt}`}`,
      entries: 1,
      reason,
      summaryChars: 0,
      ...written,
    },
  );
  if (markerId !== null && written === undefined && state.deps.user !== undefined) {
    scheduleCompactionSummary(
      {
        db: state.deps.db,
        box: state.deps.box,
        logger: state.deps.logger,
        summarize: summarizeWithOwnModel(state, managed),
      },
      {
        teamId: managed.teamId,
        userId: state.deps.user.id,
        threadId: managed.threadId,
      },
      markerId,
    );
  }
}

export function noteCompaction(
  state: SupervisorState,
  managed: ManagedThreadSession,
  record: CoordinatorCompactionRecord,
): void {
  managed.compactions.push(record);
  state.deps.logger?.info?.(
    {
      event: 'oar_coordinator_compaction',
      sessionId: managed.sessionId,
      threadId: managed.threadId,
      runtime: managed.runtime,
      ...record,
    },
    'compacted OAR coordinator context',
  );
}

export async function compactThread(
  state: SupervisorState,
  threadId: string,
  trigger: 'context_threshold' | 'idle_pre_ttl',
): Promise<CoordinatorCompactionRecord> {
  const managed = state.threads.get(threadId);
  if (!managed) throw notFound(`coordinator session for thread ${threadId}`);
  if (managed.inFlight !== null || managed.processingQueue) {
    throw new HttpError(409, 'chief thread turn in flight (回合中不压缩)');
  }
  managed.processingQueue = true;
  try {
    const record = await compactIdleThread(state, managed, trigger);
    if (state.threads.get(threadId) === managed) {
      noteCompaction(state, managed, record);
    }
    return record;
  } finally {
    managed.processingQueue = false;
    void state.ops.drainQueue(managed);
  }
}

export async function runPreCompactionMemoryFlush(
  state: SupervisorState,
  managed: ManagedThreadSession,
): Promise<'done' | 'failed'> {
  const flushed = await state.ops
    .executeTurn(managed, {
      teamId: managed.teamId,
      threadId: managed.threadId,
      kind: 'automation_wake',
      prompt: COORDINATOR_MEMORY_FLUSH_PROMPT,
      suppressTextStream: true,
    })
    .catch((error: unknown) => {
      state.deps.logger?.warn(
        { event: 'oar_coordinator_memory_flush_failed', threadId: managed.threadId, error },
        'MEMORY.md flush turn failed before compaction',
      );
      return null;
    });
  if (flushed?.status === 'completed') {
    const ts = nowMs();
    state.deps.db
      .update(chiefThread)
      .set({ memoryFlushedAt: ts, updatedAt: ts })
      .where(eq(chiefThread.id, managed.threadId))
      .run();
    return 'done';
  }
  return 'failed';
}

export async function compactIdleThread(
  state: SupervisorState,
  managed: ManagedThreadSession,
  trigger: 'context_threshold' | 'idle_pre_ttl',
): Promise<CoordinatorCompactionRecord> {
  clearIdleCompactionTimer(state, managed);
  clearBackgroundCompactionTimer(state, managed);
  const reroute = compactionRerouteDecision(state, managed);
  if (reroute.currentExhausted) {
    await reopenFreshSession(state, managed, { dropStickiness: true });
  }
  const flush = await runPreCompactionMemoryFlush(state, managed);
  if (state.threads.get(managed.threadId) !== managed) {
    return { route: 'handoff', trigger, flush };
  }
  const nativeCompactFn = managed.live.compact;
  if (
    decideRoleCompactionRoute({
      role: 'coordinator',
      trigger,
      currentExhausted: reroute.currentExhausted,
      nativeCompactAvailable:
        !reroute.forceHandoff && managed.live.harness.compaction.route === 'native',
      manualCompactionSupported: Boolean(nativeCompactFn),
    }) === 'native' &&
    nativeCompactFn !== undefined
  ) {
    const outcome = await nativeCompactFn();
    if (state.threads.get(managed.threadId) !== managed) {
      return { route: 'native', trigger, flush };
    }
    if (outcome.kind === 'completed') {
      managed.compactDue = false;
      managed.lastContextTokens = undefined;
      managed.lastTurnCacheRead = 0;
      managed.lastTurnCacheWrite = 0;
      managed.lastTurnCacheWrite1h = 0;
      resetSessionMemoryDelivered(managed.threadId, state.deps.db);
      recordCompactionAndSchedule(state, managed, trigger);
      return { route: 'native', trigger, flush };
    }
  }
  if (!reroute.currentExhausted) {
    await reopenFreshSession(state, managed, { dropStickiness: reroute.forceHandoff });
  }
  managed.lastContextTokens = undefined;
  managed.lastTurnCacheRead = 0;
  managed.lastTurnCacheWrite = 0;
  managed.lastTurnCacheWrite1h = 0;
  recordCompactionAndSchedule(state, managed, trigger);
  return {
    route: 'handoff',
    trigger,
    flush,
  };
}
