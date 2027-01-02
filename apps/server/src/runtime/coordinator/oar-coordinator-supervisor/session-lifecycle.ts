import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RawEvent } from '@cairn/oar-runtime';
import { getRoleProfile } from '@cairn/oar-runtime';
import {
  type AccountVendor,
  canonicalHarnessWireModel,
  compactionThresholdsForRole,
  type MachineAccountEntry,
} from '@cairn/shared';
import {
  computePromptPrefixSnapshot,
  type PromptPrefixSnapshot,
} from '@cairn/shared/prompt-cache-audit';
import { eq, sql } from 'drizzle-orm';
import { upsertTokenUsageWithCost } from '../../../accounts/providers/token-usage-cost.js';
import { chiefTurnUsage, session } from '../../../db/schema.js';
import { nowMs } from '../../../lib/ids.js';
import { activeServerPiProviders } from '../../../machines/server-host-accounts.js';
import { clearSessionMemoryPrefix } from '../../../memory/memory-prefix-cache.js';
import { abortShadowCompactionSlot } from '../../../runtime/conversations/shadow-compaction.js';
import {
  cleanupCoordinatorSessionArtifacts,
  syncCoordinatorPiAgentDir,
} from '../../../runtime/oar/oar-pi-agent-dir.js';
import {
  CAIRN_TURN_LOCK_ENV,
  turnLockFilePath,
} from '../../../runtime/oar/oar-pi-turn-lock-extension.js';
import { uncachedTokenTotals } from '../../../runtime/oar/oar-token-totals.js';
import {
  coordinatorPiProviderIds,
  providerIdOfModel,
} from '../../../runtime/oar/oar-worker-dispatch.js';
import { readAgentToolGroups } from '../agent-settings-control-plane.js';
import { recordContextTokenSnapshot, recordSessionInjections } from '../context-inspection.js';
import {
  assertCoordinatorAccountLaunchEnv,
  selectCoordinatorAccount,
} from '../coordinator-account.js';
import { noteThreadAccountMoved } from '../coordinator-account-switch.js';
import { ensureCoordinatorWorkspace } from '../coordinator-workspace.js';
import {
  coordinatorHarnessKey,
  planHarnessChange,
  recordHarnessOpened,
} from '../left-harness-sessions.js';
import {
  COORDINATOR_CORE_TOOL_NAMES,
  type CoordinatorMcpDeps,
  type CoordinatorMcpMount,
  coordinatorToolNames,
  mountCoordinatorMcpServers,
} from '../oar-coordinator-mcp.js';
import type { ExtractedProviderFailure } from '../oar-coordinator-runtime.js';
import {
  type CoordinatorHarnessRuntime,
  checkCoordinatorNativeOpen,
  type LiveCoordinatorSession,
  openCoordinatorOarSession,
} from '../oar-coordinator-runtime.js';
import {
  bindThreadAccount,
  boundThreadAccount,
  noteHandoffOwed,
  owedHandoff,
  recordNativeSessionAccount,
  threadAccountId,
  threadSessionId,
} from '../thread-account.js';
import {
  formatToolsChangedNotice,
  freezeMemoryPrefix,
  readToolSnapshot,
  toolSnapshotPath,
  writeToolSnapshot,
} from './prompts.js';
import { runManagedTitleRefine } from './title-oneshot.js';
import {
  currentTopModelsSnapshot,
  extractTopModelsSnapshotFromSystemPrompt,
  readTopModelsSnapshot,
  topModelsSnapshotPath,
  writeTopModelsSnapshot,
} from './top-models-sync.js';
import type {
  CoordinatorSessionInput,
  CoordinatorTurnInput,
  ManagedThreadSession,
  SupervisorState,
} from './types.js';

export function systemPromptSnapshotPath(streamsDir: string, sessionId: string): string {
  return join(streamsDir, `${sessionId}.system-prompt.txt`);
}

export function readSystemPromptSnapshot(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function writeSystemPromptSnapshot(filePath: string, text: string | null): void {
  if (text === null) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

export function clearBackgroundCompactionTimer(
  _state: SupervisorState,
  managed: ManagedThreadSession,
): void {
  if (managed.backgroundCompactTimer !== null) {
    clearTimeout(managed.backgroundCompactTimer);
    managed.backgroundCompactTimer = null;
  }
}

export function mountMcpServers(
  state: SupervisorState,
  input: Pick<
    CoordinatorMcpDeps,
    | 'teamId'
    | 'sessionId'
    | 'threadId'
    | 'turnPrompt'
    | 'turnOwnerMessageIds'
    | 'turnId'
    | 'turnProjectId'
    | 'turnAbortSignal'
    | 'runtimeBinding'
  > & { readonly projectId: string | null; readonly socketDirectory: string },
): Promise<CoordinatorMcpMount> {
  if (!getRoleProfile('coordinator').supportsHostTools) {
    throw new Error('Role "coordinator" does not permit host MCP tools');
  }
  const threadIdForTitle =
    typeof input.threadId === 'string' && input.threadId !== '' ? input.threadId : null;
  return mountCoordinatorMcpServers({
    db: state.deps.db,
    store: state.deps.store,
    machineHub: state.deps.machineHub,
    secretBox: state.deps.box,
    ...(state.deps.convHub !== undefined ? { convHub: state.deps.convHub } : {}),
    ...(state.deps.hub !== undefined ? { hub: state.deps.hub } : {}),
    ...(state.deps.user !== undefined ? { user: state.deps.user } : {}),
    ...(state.deps.githubAppIdentity !== undefined
      ? { githubAppIdentity: state.deps.githubAppIdentity }
      : {}),
    ...(state.deps.dataDir !== undefined ? { dataDir: state.deps.dataDir } : {}),
    ...(state.deps.homeDir !== undefined ? { homeDir: state.deps.homeDir } : {}),
    ...(state.deps.skillsDir !== undefined ? { skillsDir: state.deps.skillsDir } : {}),
    attachmentsDir: state.deps.attachmentsDir,
    ...(state.deps.reposDir !== undefined ? { reposDir: state.deps.reposDir } : {}),
    ...(state.deps.askUserParkMs !== undefined ? { askUserParkMs: state.deps.askUserParkMs } : {}),
    ...(state.deps.logger !== undefined ? { logger: state.deps.logger } : {}),
    ...(state.deps.mcpPorts ?? {}),
    ...(state.deps.onMcpToolCall !== undefined ? { onMcpToolCall: state.deps.onMcpToolCall } : {}),
    ...(threadIdForTitle !== null
      ? {
          refineTaskTitle: async (requestText, options) => {
            const managed = state.threads.get(threadIdForTitle);
            if (managed === undefined || state.disposingAll) return null;
            return runManagedTitleRefine(state, managed, requestText, options);
          },
        }
      : {}),
    ...input,
  });
}

function resolveSocketDirectory(state: SupervisorState): string {
  return state.deps.socketDirectory ?? join(state.deps.streamsDir, '.host-tools');
}

export async function checkReadiness(
  state: SupervisorState,
  input: {
    readonly teamId: string;
    readonly runtime: Exclude<CoordinatorHarnessRuntime, 'pi'>;
    readonly provider: string;
    readonly model: string;
  },
): Promise<void> {
  const model = canonicalHarnessWireModel(input.runtime, input.model, input.provider);
  const account = selectCoordinatorAccount(
    {
      db: state.deps.db,
      homeDir: state.deps.homeDir,
      store: state.deps.store,
    },
    { teamId: input.teamId, runtime: input.runtime, model },
  );
  const probeId = `readiness-${randomUUID()}`;
  const mount = await mountMcpServers(state, {
    teamId: input.teamId,
    sessionId: probeId,
    threadId: probeId,
    projectId: null,
    socketDirectory: resolveSocketDirectory(state),
  });
  try {
    await checkCoordinatorNativeOpen({
      runtime: input.runtime,
      registry: state.registry,
      cwd: ensureCoordinatorWorkspace(state.deps.streamsDir, 'readiness'),
      model,
      ...(account.kind === 'selected'
        ? { accountEnv: assertCoordinatorAccountLaunchEnv(account) }
        : {}),
      mcpServers: mount.mcpServers,
    });
  } finally {
    await mount.close();
  }
}

export function selectAccount(
  state: SupervisorState,
  thread: { readonly teamId: string; readonly threadId: string },
  runtime: CoordinatorHarnessRuntime,
  model: string | undefined,
  options?: { readonly dropStickiness?: boolean | undefined },
) {
  return selectCoordinatorAccount(
    {
      db: state.deps.db,
      homeDir: state.deps.homeDir,
      store: state.deps.store,
    },
    {
      teamId: thread.teamId,
      runtime,
      model,
      boundAccountId: options?.dropStickiness
        ? undefined
        : threadAccountId(state.deps.store, thread, coordinatorHarnessKey(runtime, model)),
    },
  );
}

export function moveThreadToAccount(
  state: SupervisorState,
  thread: { readonly teamId: string; readonly threadId: string },
  input: {
    readonly vendor: AccountVendor;
    readonly account: MachineAccountEntry;
    readonly model: string | undefined;
    readonly sessionId: string;
  },
): void {
  const before = boundThreadAccount(state.deps.store, thread);
  bindThreadAccount(
    state.deps.store,
    thread,
    { accountId: input.account.id, model: input.model },
    input.sessionId,
  );
  if (before.accountId === undefined || before.accountId === input.account.id) return;
  if (before.model !== input.model) return;
  const { hub, user } = state.deps;
  if (hub === undefined || user === undefined) return;
  noteThreadAccountMoved(
    {
      db: state.deps.db,
      hub,
      machineHub: state.deps.machineHub,
      user,
      ...(state.deps.logger !== undefined ? { logger: state.deps.logger } : {}),
    },
    {
      ...thread,
      vendor: input.vendor,
      fromAccountId: before.accountId,
      nextAccount: input.account,
    },
  );
}

export function sessionFingerprints(
  state: SupervisorState,
  teamId: string,
  account?: ReturnType<typeof selectAccount>,
): {
  readonly credentialFingerprint: string;
  readonly toolsFingerprint: string;
} {
  const baseCredentialFingerprint = activeServerPiProviders(state.deps.db)
    .map((s) => `${s.providerId}:${s.credentialFingerprint}`)
    .sort()
    .join(',');
  const credentialFingerprint =
    account?.kind === 'selected'
      ? `${baseCredentialFingerprint}##account:${account.vendor}:${account.account.id}`
      : baseCredentialFingerprint;
  const toolsFingerprint = [
    coordinatorToolNames(state.deps.db, teamId)
      .filter((n) => !(COORDINATOR_CORE_TOOL_NAMES as readonly string[]).includes(n))
      .sort()
      .join(','),
    JSON.stringify(readAgentToolGroups(state.deps.db, teamId)),
  ].join('##');
  return { credentialFingerprint, toolsFingerprint };
}

async function configureLiveSession(
  live: LiveCoordinatorSession,
  change: { readonly model?: string; readonly effort?: string },
): Promise<boolean> {
  try {
    if (live.configure) return (await live.configure(change)).kind === 'accepted';
    if (change.model !== undefined) {
      if (!live.setModel || (await live.setModel(change.model)).kind !== 'accepted') return false;
    }
    if (change.effort !== undefined) {
      if (!live.setEffort || (await live.setEffort(change.effort)).kind !== 'accepted')
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function switchSessionForTurn(
  state: SupervisorState,
  managed: ManagedThreadSession,
  change: { readonly model?: string; readonly effort?: string },
): Promise<void> {
  const sameHarness =
    change.model === undefined ||
    coordinatorHarnessKey(managed.runtime, managed.model) ===
      coordinatorHarnessKey(managed.runtime, change.model);
  const switched = sameHarness && (await configureLiveSession(managed.live, change));
  if (state.threads.get(managed.threadId) !== managed) return;
  if (!switched) {
    await disposeThreadSession(state, managed.threadId);
    return;
  }
  if (change.model !== undefined) {
    managed.model = change.model;
    abortShadowCompactionSlot(managed.shadowCompaction, (live) => live.dispose());
    managed.shadowCompaction = null;
  }
  if (change.effort !== undefined) managed.effort = change.effort;
}

export function threadSessionMetadata(
  state: SupervisorState,
  thread: { readonly teamId: string; readonly threadId: string },
): ReturnType<SupervisorState['deps']['store']['readSessionMetadata']> {
  const sessionId = threadSessionId(state.deps.store, thread);
  return sessionId === undefined ? null : state.deps.store.readSessionMetadata(sessionId);
}

export async function ensureManagedSession(
  state: SupervisorState,
  input: CoordinatorSessionInput,
): Promise<ManagedThreadSession> {
  const runtime = input.runtime ?? state.defaultRuntime;
  const wireModel =
    input.model !== undefined
      ? canonicalHarnessWireModel(runtime, input.model, input.provider)
      : undefined;

  for (;;) {
    while (state.pendingDisposals.has(input.threadId)) {
      await state.pendingDisposals.get(input.threadId);
    }
    const inFlightOpen = state.openingSessions.get(input.threadId);
    if (inFlightOpen !== undefined) {
      await inFlightOpen.catch(() => undefined);
      continue;
    }
    const inFlightRefresh = state.refreshingTools.get(input.threadId);
    if (inFlightRefresh !== undefined) {
      await inFlightRefresh.catch(() => undefined);
      continue;
    }
    const existing = state.threads.get(input.threadId);
    const account = selectAccount(state, input, runtime, wireModel ?? existing?.model);
    const { credentialFingerprint, toolsFingerprint } = sessionFingerprints(
      state,
      input.teamId,
      account,
    );
    if (existing) {
      if (
        existing.runtime !== runtime ||
        existing.credentialFingerprint !== credentialFingerprint ||
        (input.effort === null && existing.effort !== undefined)
      ) {
        await disposeThreadSession(state, input.threadId);
        continue;
      }
      const change = {
        ...(wireModel !== undefined && existing.model !== wireModel ? { model: wireModel } : {}),
        ...(typeof input.effort === 'string' && existing.effort !== input.effort
          ? { effort: input.effort }
          : {}),
      };
      if (change.model !== undefined || change.effort !== undefined) {
        await switchSessionForTurn(state, existing, change);
        continue;
      }
      if (existing.toolsFingerprint !== toolsFingerprint) {
        const runtimeImpl = state.registry.get(existing.runtime);
        const supportsLiveToolRefresh = runtimeImpl.mcpToolsListChanged === 'full';
        if (supportsLiveToolRefresh) {
          const refreshTask = (async () => {
            const nextTools = await existing.mcpMount.refreshTools();
            if (state.threads.get(input.threadId) !== existing) return;
            const nextSnapshot = [...nextTools.map((t) => t.name)].sort((a, b) =>
              a.localeCompare(b),
            );
            const snapshotFile = toolSnapshotPath(state.deps.streamsDir, existing.sessionId);
            const previousSnapshot = readToolSnapshot(snapshotFile) ?? existing.currentToolSnapshot;
            const notice = formatToolsChangedNotice(previousSnapshot, nextSnapshot);
            existing.toolsFingerprint = toolsFingerprint;
            existing.currentToolSnapshot = nextSnapshot;
            existing.pendingToolsChangedNotice = notice;
          })();
          state.refreshingTools.set(input.threadId, refreshTask);
          try {
            await refreshTask;
          } finally {
            if (state.refreshingTools.get(input.threadId) === refreshTask) {
              state.refreshingTools.delete(input.threadId);
            }
          }
          if (state.threads.get(input.threadId) !== existing) {
            continue;
          }
        } else {
          await disposeThreadSession(state, input.threadId);
          continue;
        }
      }
      return existing;
    }
    const openTask = openManagedSession(state, {
      ...input,
      effort: input.effort ?? undefined,
      runtime,
      wireModel,
      account,
      credentialFingerprint,
      toolsFingerprint,
    });
    state.openingSessions.set(input.threadId, openTask);
    try {
      return await openTask;
    } finally {
      if (state.openingSessions.get(input.threadId) === openTask) {
        state.openingSessions.delete(input.threadId);
      }
    }
  }
}

export async function openManagedSession(
  state: SupervisorState,
  input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly runtime: CoordinatorHarnessRuntime;
    readonly provider?: string;
    readonly model?: string;
    readonly wireModel: string | undefined;
    readonly effort?: string;
    readonly cwd?: string;
    readonly account: ReturnType<typeof selectAccount>;
    readonly credentialFingerprint: string;
    readonly toolsFingerprint: string;
  },
): Promise<ManagedThreadSession> {
  const { runtime, wireModel, account, credentialFingerprint, toolsFingerprint } = input;
  const created = await state.deps.store.createSessionIfAbsent({
    teamId: input.teamId,
    kind: 'coordinator',
    runtime,
    ...(account.kind === 'selected' ? { machineId: account.machineId } : {}),
    parentChiefThreadId: input.threadId,
    dispatchClientMessageId: input.threadId,
  });
  const sessionId = created.session.id;
  const change = planHarnessChange(
    { db: state.deps.db, store: state.deps.store, now: nowMs() },
    {
      sessionId,
      threadId: input.threadId,
      storedRuntime: created.session.runtime,
      runtime,
      model: wireModel,
      accountId: account.kind === 'selected' ? account.account.id : undefined,
      nativeSessionId: state.lifecycleStore.load(sessionId)?.nativeSessionId,
    },
  );
  const selectedMachineId = account.kind === 'selected' ? account.machineId : undefined;
  if (
    created.session.runtime !== runtime ||
    (selectedMachineId !== undefined && created.session.machineId !== selectedMachineId)
  ) {
    state.deps.db
      .update(session)
      .set({
        runtime,
        ...(selectedMachineId !== undefined ? { machineId: selectedMachineId } : {}),
      })
      .where(eq(session.id, sessionId))
      .run();
  }
  const turnLockFile =
    runtime === 'pi'
      ? turnLockFilePath(state.deps.dataDir ?? state.deps.streamsDir, sessionId)
      : undefined;
  const piEnv =
    runtime === 'pi'
      ? {
          ...syncCoordinatorPiAgentDir({
            db: state.deps.db,
            box: state.deps.box,
            ...(state.deps.homeDir !== undefined ? { homeDir: state.deps.homeDir } : {}),
            ...(state.deps.dataDir !== undefined ? { dataDir: state.deps.dataDir } : {}),
            teamId: input.teamId,
            allowedProviderIds: coordinatorPiProviderIds(
              state.deps.db,
              input.teamId,
              input.provider ?? providerIdOfModel(input.model),
            ),
          }),
          ...(turnLockFile !== undefined ? { [CAIRN_TURN_LOCK_ENV]: turnLockFile } : {}),
        }
      : undefined;
  if (!created.created && created.session.parentChiefThreadId === null) {
    state.deps.db
      .update(session)
      .set({ parentChiefThreadId: input.threadId })
      .where(eq(session.id, sessionId))
      .run();
  }
  const socketDirectory = resolveSocketDirectory(state);
  const cwd = ensureCoordinatorWorkspace(state.deps.streamsDir, input.threadId);

  const turnPromptRef: { current: string | null } = { current: null };
  const turnOwnerMessageIdsRef: { current: readonly string[] } = { current: [] };
  const turnIdRef: { current: string | null } = { current: null };
  const turnProjectIdRef: { current: string | null } = { current: input.projectId ?? null };
  const turnAbortControllerRef: { current: AbortController | null } = { current: null };
  const mcpMount = await mountMcpServers(state, {
    teamId: input.teamId,
    sessionId,
    threadId: input.threadId,
    projectId: input.projectId ?? null,
    socketDirectory,
    turnPrompt: () => turnPromptRef.current,
    turnOwnerMessageIds: () => turnOwnerMessageIdsRef.current,
    turnId: () => turnIdRef.current,
    turnProjectId: () => turnProjectIdRef.current,
    turnAbortSignal: () => turnAbortControllerRef.current?.signal,
    runtimeBinding: () => {
      const liveManaged = state.threads.get(input.threadId);
      if (liveManaged !== undefined) {
        return {
          runtime: liveManaged.runtime,
          model: liveManaged.model,
          accountId: liveManaged.accountId,
          machineId: liveManaged.accountMachineId,
        };
      }
      return {
        runtime,
        model: wireModel,
        accountId: account.kind === 'selected' ? account.account.id : undefined,
        machineId: account.kind === 'selected' ? account.machineId : undefined,
      };
    },
  });

  const threadRawListeners = new Set<(record: RawEvent) => void>();
  const threadFailureListeners = new Set<(evidence: ExtractedProviderFailure) => void>();
  try {
    const attemptingNativeResume =
      change.returnTo !== null ||
      (!change.switched &&
        !change.accountChanged &&
        state.lifecycleStore.load(sessionId)?.nativeSessionId !== undefined);
    const promptSnapshotFile = systemPromptSnapshotPath(state.deps.streamsDir, sessionId);
    const savedSystemPrompt = attemptingNativeResume
      ? readSystemPromptSnapshot(promptSnapshotFile)
      : null;
    let appendSystemPrompt: string | null;
    let initialTopModelsSnapshot = currentTopModelsSnapshot(state.deps.db, input.teamId);
    if (savedSystemPrompt !== null) {
      appendSystemPrompt = savedSystemPrompt;
      initialTopModelsSnapshot =
        readTopModelsSnapshot(topModelsSnapshotPath(state.deps.streamsDir, sessionId)) ??
        extractTopModelsSnapshotFromSystemPrompt(savedSystemPrompt);
    } else {
      clearSessionMemoryPrefix(input.threadId, state.deps.db);
      freezeMemoryPrefix(state, input.threadId, input.teamId, input.projectId ?? null);
      appendSystemPrompt = await state.loadAppendSystemPrompt({
        teamId: input.teamId,
        threadId: input.threadId,
        projectId: input.projectId ?? null,
        runtime,
        cwd,
      });
      writeSystemPromptSnapshot(promptSnapshotFile, appendSystemPrompt);
      writeTopModelsSnapshot(
        topModelsSnapshotPath(state.deps.streamsDir, sessionId),
        initialTopModelsSnapshot,
      );
    }
    const live = await openCoordinatorOarSession({
      sessionId,
      runtime,
      registry: state.registry,
      store: state.deps.store,
      lifecycleStore: state.lifecycleStore,
      cwd,
      ...(wireModel !== undefined ? { model: wireModel } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(piEnv !== undefined ? { env: piEnv } : {}),
      ...(account.kind === 'selected'
        ? { accountEnv: assertCoordinatorAccountLaunchEnv(account) }
        : {}),
      ...(appendSystemPrompt !== null ? { appendSystemPrompt } : {}),
      mcpServers: mcpMount.mcpServers,
      hostToolsBridge: mcpMount.bridge,
      ...(state.deps.keepaliveTtlMs !== undefined
        ? { keepaliveTtlMs: state.deps.keepaliveTtlMs }
        : {}),
      ...(change.returnTo !== null
        ? { resumeNativeSessionId: change.returnTo.nativeSessionId }
        : change.switched || change.accountChanged
          ? { forceFreshNativeSession: true }
          : {}),
      onRawEvent: (record) => {
        for (const fn of threadRawListeners) fn(record);
      },
      onProviderFailure: (evidence) => {
        for (const fn of threadFailureListeners) fn(evidence);
      },
    });
    if (state.disposingAll) {
      await live.dispose().catch(() => {});
      throw new Error('coordinator supervisor is disposing');
    }
    const currentToolSnapshot = [...mcpMount.tools.map((t) => t.name)].sort((a, b) =>
      a.localeCompare(b),
    );
    const snapshotFile = toolSnapshotPath(state.deps.streamsDir, sessionId);
    const previousToolSnapshot = readToolSnapshot(snapshotFile);
    const pendingToolsChangedNotice = formatToolsChangedNotice(
      previousToolSnapshot,
      currentToolSnapshot,
    );
    if (previousToolSnapshot === null) {
      writeToolSnapshot(snapshotFile, currentToolSnapshot);
    }
    const returned = change.returnTo !== null && live.recoveredFreshNative !== true;
    const openedFreshNative = !attemptingNativeResume || live.recoveredFreshNative === true;
    if (openedFreshNative) {
      state.lastCacheAuditSnapshotByThread.delete(input.threadId);
    }
    recordHarnessOpened(
      state.deps.store,
      sessionId,
      change,
      returned ? change.returnTo.seenUntil : null,
    );
    if (
      live.recoveredFreshNative === true ||
      ((change.switched || change.accountChanged) && !returned)
    ) {
      noteHandoffOwed(state.deps.store, sessionId, true);
    }
    if (account.kind === 'selected') {
      moveThreadToAccount(
        state,
        { teamId: input.teamId, threadId: input.threadId },
        { vendor: account.vendor, account: account.account, model: wireModel, sessionId },
      );
    }
    recordNativeSessionAccount(
      state.deps.store,
      sessionId,
      account.kind === 'selected' ? account.account.id : undefined,
    );
    const activeManaged: ManagedThreadSession = {
      teamId: input.teamId,
      threadId: input.threadId,
      projectId: input.projectId ?? null,
      model: wireModel,
      effort: input.effort,
      cwd,
      sessionId,
      shadowEpochSeq: 0,
      runtime,
      credentialFingerprint,
      toolsFingerprint,
      ...(account.kind === 'selected'
        ? {
            accountId: account.account.id,
            accountMachineId: account.machineId,
            accountEnv: account.env,
          }
        : {}),
      ...(piEnv !== undefined ? { env: piEnv } : {}),
      ...(turnLockFile !== undefined ? { turnLockFile } : {}),
      turnPromptRef,
      turnOwnerMessageIdsRef,
      turnIdRef,
      turnProjectIdRef,
      turnAbortControllerRef,
      backgroundCompactTimer: null,
      live,
      pendingHandoff: owedHandoff(state.deps.store, sessionId),
      pendingToolsChangedNotice,
      currentToolSnapshot,
      openedSystemPrompt: appendSystemPrompt,
      deliveredTopModelsSnapshot: initialTopModelsSnapshot,
      toolCallAt: null,
      compactDue: false,
      shadowCompactDue: false,
      shadowCompaction: null,
      pendingShadowIncrementalTurns: [],
      compactions: [],
      mcpMount,
      rawEventListeners: threadRawListeners,
      providerFailureListeners: threadFailureListeners,
      inFlight: null,
      queue: [],
      processingQueue: false,
      steerDeliveries: Promise.resolve(),
    };
    state.threads.set(input.threadId, activeManaged);
    state.deps.logger?.info?.(
      {
        event: 'oar_coordinator_session_opened',
        sessionId,
        threadId: input.threadId,
        runtime,
        ...(wireModel !== undefined ? { model: wireModel } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        mcpTools: mcpMount.tools.map((t) => t.name),
        appendSystemPromptChars: appendSystemPrompt?.length ?? 0,
        streamFile: join(state.deps.streamsDir, `${sessionId}.jsonl`),
      },
      'opened OAR coordinator session',
    );
    recordSessionInjections(state.deps.streamsDir, sessionId, appendSystemPrompt, mcpMount.tools);
    return activeManaged;
  } catch (error) {
    clearSessionMemoryPrefix(input.threadId, state.deps.db);
    await mcpMount.close();
    throw error;
  }
}

export function resolveFreshSessionCredentials(
  state: SupervisorState,
  managed: ManagedThreadSession,
  options?: { readonly dropStickiness?: boolean | undefined },
): {
  readonly env: Record<string, string> | undefined;
  readonly accountId: string | undefined;
  readonly accountMachineId: string | undefined;
  readonly accountEnv: Record<string, string> | undefined;
  readonly credentialFingerprint: string;
} {
  let env = managed.env;
  if (managed.runtime === 'pi') {
    env = {
      ...syncCoordinatorPiAgentDir({
        db: state.deps.db,
        box: state.deps.box,
        ...(state.deps.homeDir !== undefined ? { homeDir: state.deps.homeDir } : {}),
        ...(state.deps.dataDir !== undefined ? { dataDir: state.deps.dataDir } : {}),
        teamId: managed.teamId,
        allowedProviderIds: coordinatorPiProviderIds(
          state.deps.db,
          managed.teamId,
          providerIdOfModel(managed.model),
        ),
      }),
      ...(managed.turnLockFile !== undefined
        ? { [CAIRN_TURN_LOCK_ENV]: managed.turnLockFile }
        : {}),
    };
  }
  let account: ReturnType<typeof selectAccount> | undefined;
  let accountId = managed.accountId;
  let accountMachineId = managed.accountMachineId;
  let accountEnv = managed.accountEnv;
  if (managed.runtime !== 'pi') {
    account = selectAccount(state, managed, managed.runtime, managed.model, options);
    if (account.kind === 'selected') {
      accountId = account.account.id;
      accountMachineId = account.machineId;
      accountEnv = assertCoordinatorAccountLaunchEnv(account);
      moveThreadToAccount(
        state,
        { teamId: managed.teamId, threadId: managed.threadId },
        {
          vendor: account.vendor,
          account: account.account,
          model: managed.model,
          sessionId: managed.sessionId,
        },
      );
    }
  }
  const credentialFingerprint = sessionFingerprints(
    state,
    managed.teamId,
    account,
  ).credentialFingerprint;
  return { env, accountId, accountMachineId, accountEnv, credentialFingerprint };
}

export async function openFreshManagedLiveSession(
  state: SupervisorState,
  managed: ManagedThreadSession,
  opts: {
    readonly sessionId: string;
    readonly env: Record<string, string> | undefined;
    readonly accountEnv: Record<string, string> | undefined;
    readonly appendSystemPrompt: string | null;
  },
) {
  return openCoordinatorOarSession({
    sessionId: opts.sessionId,
    runtime: managed.runtime,
    registry: state.registry,
    store: state.deps.store,
    lifecycleStore: state.lifecycleStore,
    cwd: managed.cwd,
    ...(managed.model !== undefined ? { model: managed.model } : {}),
    ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.accountEnv !== undefined ? { accountEnv: opts.accountEnv } : {}),
    ...(opts.appendSystemPrompt !== null ? { appendSystemPrompt: opts.appendSystemPrompt } : {}),
    mcpServers: managed.mcpMount.mcpServers,
    ...(state.deps.keepaliveTtlMs !== undefined
      ? { keepaliveTtlMs: state.deps.keepaliveTtlMs }
      : {}),
    forceFreshNativeSession: true,
    onRawEvent: (record) => {
      for (const fn of managed.rawEventListeners) fn(record);
    },
    onProviderFailure: (evidence) => {
      for (const fn of managed.providerFailureListeners) fn(evidence);
    },
  });
}

export function oweHandoff(state: SupervisorState, managed: ManagedThreadSession): void {
  managed.pendingHandoff = { since: null };
  noteHandoffOwed(state.deps.store, managed.sessionId, true);
}

export async function reopenFreshSession(
  state: SupervisorState,
  managed: ManagedThreadSession,
  options?: { readonly dropStickiness?: boolean | undefined },
): Promise<void> {
  clearBackgroundCompactionTimer(state, managed);
  await managed.live.dispose().catch((error: unknown) => {
    state.deps.logger?.warn?.(
      { event: 'oar_coordinator_dispose_failed', threadId: managed.threadId, error },
      'Failed to dispose coordinator session before a fresh-session handoff',
    );
  });
  clearSessionMemoryPrefix(managed.threadId, state.deps.db);
  freezeMemoryPrefix(state, managed.threadId, managed.teamId, managed.projectId);
  const freshTopModels = currentTopModelsSnapshot(state.deps.db, managed.teamId);
  const appendSystemPrompt = await state.loadAppendSystemPrompt({
    teamId: managed.teamId,
    threadId: managed.threadId,
    projectId: managed.projectId,
    runtime: managed.runtime,
    cwd: managed.cwd,
  });
  const fresh = resolveFreshSessionCredentials(state, managed, options);
  managed.env = fresh.env;
  managed.accountId = fresh.accountId;
  managed.accountMachineId = fresh.accountMachineId;
  managed.accountEnv = fresh.accountEnv;
  managed.credentialFingerprint = fresh.credentialFingerprint;
  if (fresh.accountMachineId !== undefined) {
    state.deps.db
      .update(session)
      .set({ machineId: fresh.accountMachineId })
      .where(eq(session.id, managed.sessionId))
      .run();
  }
  try {
    managed.live = await openFreshManagedLiveSession(state, managed, {
      sessionId: managed.sessionId,
      env: managed.env,
      accountEnv: managed.accountEnv,
      appendSystemPrompt,
    });
    managed.openedSystemPrompt = appendSystemPrompt;
    managed.deliveredTopModelsSnapshot = freshTopModels;
    writeSystemPromptSnapshot(
      systemPromptSnapshotPath(state.deps.streamsDir, managed.sessionId),
      appendSystemPrompt,
    );
    writeTopModelsSnapshot(
      topModelsSnapshotPath(state.deps.streamsDir, managed.sessionId),
      freshTopModels,
    );
    state.lastCacheAuditSnapshotByThread.delete(managed.threadId);
  } catch (error) {
    await disposeManagedSession(state, managed.threadId, managed).catch(() => undefined);
    throw error;
  }
  recordNativeSessionAccount(state.deps.store, managed.sessionId, managed.accountId);
  recordSessionInjections(
    state.deps.streamsDir,
    managed.sessionId,
    appendSystemPrompt,
    managed.mcpMount.tools,
  );
  managed.toolCallAt = null;
  managed.compactDue = false;
  oweHandoff(state, managed);
}
export async function disposeThreadSession(
  state: SupervisorState,
  threadId: string,
): Promise<void> {
  state.reanchorTracker.reset(threadId);
  state.subdirAgentsTracker.clearThread(threadId);
  clearSessionMemoryPrefix(threadId, state.deps.db);
  const managed = state.threads.get(threadId);
  if (!managed) return;
  state.threads.delete(threadId);
  await disposeManagedSession(state, threadId, managed);
}

export function disposeManagedSession(
  state: SupervisorState,
  threadId: string,
  managed: ManagedThreadSession,
): Promise<void> {
  managed.inFlight?.abort('Session disposed');
  abortShadowCompactionSlot(managed.shadowCompaction, (live) => live.dispose());
  managed.shadowCompaction = null;
  clearBackgroundCompactionTimer(state, managed);
  state.reanchorTracker.reset(threadId);
  clearSessionMemoryPrefix(threadId, state.deps.db);
  if (state.threads.get(threadId) === managed) {
    state.threads.delete(threadId);
  }
  const prev = state.pendingDisposals.get(threadId) ?? Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      try {
        await managed.live.dispose();
      } finally {
        await managed.mcpMount.close();
        cleanupCoordinatorSessionArtifacts(state.deps.dataDir, managed);
      }
    })
    .finally(() => {
      if (state.pendingDisposals.get(threadId) === task) {
        state.pendingDisposals.delete(threadId);
      }
    });
  state.pendingDisposals.set(threadId, task);
  return task;
}

export async function disposeAll(state: SupervisorState): Promise<void> {
  state.disposingAll = true;
  try {
    if (state.openingSessions.size > 0) {
      await Promise.allSettled([...state.openingSessions.values()]);
    }
    for (const threadId of [...state.threads.keys()]) {
      await disposeThreadSession(state, threadId);
    }
    for (const change of state.modelChanges.values()) {
      if (change.timer !== null) clearTimeout(change.timer);
    }
    state.modelChanges.clear();
    await Promise.all([...state.scratchSessions].map((scratch) => scratch.close()));
  } finally {
    state.disposingAll = false;
  }
}

export function recordCoordinatorUsage(
  state: SupervisorState,
  managed: ManagedThreadSession,
  input: CoordinatorTurnInput,
  usagePayload: unknown,
  ttftMs: number | null = null,
): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
} | null {
  if (!usagePayload || typeof usagePayload !== 'object') return null;
  const payload = usagePayload as {
    tokens?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cacheWrite1h?: number;
    };
    context?: { tokens?: number | null; contextWindow?: number | null };
  };
  const rawTokens = payload.tokens;
  const totCr = typeof rawTokens?.cacheRead === 'number' ? rawTokens.cacheRead : 0;
  const totCw = typeof rawTokens?.cacheWrite === 'number' ? rawTokens.cacheWrite : 0;
  const { input: totIn, output: totOut } = uncachedTokenTotals({
    input: typeof rawTokens?.input === 'number' ? rawTokens.input : 0,
    output: typeof rawTokens?.output === 'number' ? rawTokens.output : 0,
    cacheRead: totCr,
    cacheWrite: totCw,
  });
  const totCw1h = typeof rawTokens?.cacheWrite1h === 'number' ? rawTokens.cacheWrite1h : 0;

  const prev = managed.lastUsageTotals ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
  };
  const deltaIn = totIn >= prev.input ? totIn - prev.input : totIn;
  const deltaOut = totOut >= prev.output ? totOut - prev.output : totOut;
  const deltaCr = totCr >= prev.cacheRead ? totCr - prev.cacheRead : totCr;
  const deltaCw = totCw >= prev.cacheWrite ? totCw - prev.cacheWrite : totCw;
  const deltaCw1h = totCw1h >= prev.cacheWrite1h ? totCw1h - prev.cacheWrite1h : totCw1h;
  if (rawTokens) {
    managed.lastUsageTotals = {
      input: totIn,
      output: totOut,
      cacheRead: totCr,
      cacheWrite: totCw,
      cacheWrite1h: totCw1h,
    };
  }

  const model = managed.model ?? managed.runtime;
  const ctxTokens =
    typeof payload.context?.tokens === 'number' ? payload.context.tokens : undefined;
  const ctxWindow =
    typeof payload.context?.contextWindow === 'number' ? payload.context.contextWindow : null;
  if (ctxTokens !== undefined) {
    managed.lastContextTokens = ctxTokens;
    recordContextTokenSnapshot(state.deps.streamsDir, managed.sessionId, ctxTokens);
  }
  if (rawTokens) {
    managed.lastTurnCacheRead = deltaCr;
    managed.lastTurnCacheWrite = deltaCw;
    managed.lastTurnCacheWrite1h = deltaCw1h;
  }
  const roleThresholds =
    ctxWindow !== null && ctxWindow > 0
      ? compactionThresholdsForRole('coordinator', ctxWindow, { modelId: model })
      : null;
  const compactAt = roleThresholds !== null ? roleThresholds.backgroundAt : null;
  const shadowAt = roleThresholds !== null ? roleThresholds.shadowAt : null;
  if (ctxTokens !== undefined && compactAt !== null && ctxTokens >= compactAt) {
    managed.compactDue = true;
  } else if (ctxTokens !== undefined && shadowAt !== null && ctxTokens >= shadowAt) {
    managed.shadowCompactDue = true;
  }
  const stepId = input.messageId ?? `${managed.sessionId}:${managed.live.runEpoch}`;
  const accountId = managed.accountId?.trim() ?? '';
  const hasTokenDelta = deltaIn !== 0 || deltaOut !== 0 || deltaCr !== 0 || deltaCw !== 0;

  try {
    if (hasTokenDelta) {
      upsertTokenUsageWithCost(state.deps.db, {
        buildId: managed.threadId,
        teamId: managed.teamId,
        model,
        accountId,
        delta: {
          input: deltaIn,
          output: deltaOut,
          cacheRead: deltaCr,
          cacheWrite: deltaCw,
        },
      });
    }
    if (hasTokenDelta || ctxTokens !== undefined) {
      const now = nowMs();
      state.deps.db
        .insert(chiefTurnUsage)
        .values({
          stepId,
          threadId: managed.threadId,
          model,
          accountId,
          input: deltaIn,
          output: deltaOut,
          cacheRead: deltaCr,
          cacheWrite: deltaCw,
          cacheWrite1h: deltaCw1h,
          ttftMs,
          contextTokens: ctxTokens ?? null,
          contextWindow: ctxWindow,
          compactAt,
          createdAt: now,
          firstReportAt: now,
        })
        .onConflictDoUpdate({
          target: [chiefTurnUsage.stepId, chiefTurnUsage.model, chiefTurnUsage.accountId],
          set: {
            input: sql`${chiefTurnUsage.input} + ${deltaIn}`,
            output: sql`${chiefTurnUsage.output} + ${deltaOut}`,
            cacheRead: sql`${chiefTurnUsage.cacheRead} + ${deltaCr}`,
            cacheWrite: sql`${chiefTurnUsage.cacheWrite} + ${deltaCw}`,
            cacheWrite1h: sql`${chiefTurnUsage.cacheWrite1h} + ${deltaCw1h}`,
            ...(ttftMs !== null
              ? { ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${ttftMs})` }
              : {}),
            createdAt: now,
            ...(ctxTokens !== undefined
              ? { contextTokens: ctxTokens, contextWindow: ctxWindow, compactAt }
              : {}),
          },
        })
        .run();
    }
  } catch (error) {
    state.deps.logger?.warn?.(
      { event: 'oar_coordinator_usage_record_failed', threadId: managed.threadId, error },
      'failed to record OAR coordinator usage',
    );
  }
  return {
    input: deltaIn,
    output: deltaOut,
    cacheRead: deltaCr,
    cacheWrite: deltaCw,
    cacheWrite1h: deltaCw1h,
  };
}

export function buildCoordinatorPrefixSnapshot(
  managed: ManagedThreadSession,
  sentAt: number,
): PromptPrefixSnapshot {
  return computePromptPrefixSnapshot({
    sentAt,
    modelKey: managed.model ?? managed.runtime,
    effort: managed.effort ?? null,
    systemPrompt: managed.openedSystemPrompt,
    tools: managed.currentToolSnapshot,
    messages: [],
  });
}
