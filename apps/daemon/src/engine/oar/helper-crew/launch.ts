import { CLIENT_ERROR_CODES } from '@cairn/shared';
import { cleanupHelperWorktree, createHelperWorktree } from './git-workspace.js';
import { buildHelperSpawnOptions } from './readonly-runtime.js';
import {
  type CallHelperInput,
  type CallHelperResult,
  DEFAULT_HELPER_WORKSPACE_MODE,
  type GitSnapshot,
  type HelperCrewContext,
  type HelperNextAction,
  type HelperSpawnResult,
  type HelperWorkspaceMode,
  type TrackedHelper,
} from './types.js';

function callHelperNextActions(helperId: string): readonly HelperNextAction[] {
  return [
    {
      tool: 'wait_helpers',
      helperId,
      reason: 'Collect helper output, branch, headSha, and diffstat when finished.',
    },
    {
      tool: 'send_helper',
      helperId,
      reason: 'Send a follow-up, steer, or queued message to this helper.',
      discovery: 'mcp_search_tools',
    },
    {
      tool: 'stop_helper',
      helperId,
      reason: 'Interrupt and close this helper if it is no longer needed.',
      discovery: 'mcp_search_tools',
    },
  ];
}

export function reportPreUploadTermination(
  ctx: HelperCrewContext,
  serverSessionId: string | undefined,
  status: 'failed' | 'interrupted',
  record?: TrackedHelper,
): void {
  if (serverSessionId === undefined || ctx.reportHelperStatusCallback === undefined) return;
  if (record?.upload !== undefined || record?.serverStatusReported === true) return;
  if (record !== undefined) record.serverStatusReported = true;
  void Promise.resolve(ctx.reportHelperStatusCallback(serverSessionId, status)).catch((error) => {
    ctx.onErrorCallback?.(error);
  });
}

function allocateHelperId(
  ctx: HelperCrewContext,
  name: string | undefined,
  runtime: string,
): string {
  const trimmed = name?.trim();
  if (trimmed && !ctx.helpers.has(trimmed)) return trimmed;
  const base = trimmed && trimmed.length > 0 ? trimmed : runtime;
  let candidate = `${base}-${ctx.nextQueuedId++}`;
  while (ctx.helpers.has(candidate)) {
    candidate = `${base}-${ctx.nextQueuedId++}`;
  }
  return candidate;
}

function replayBufferedReports(ctx: HelperCrewContext, agentId: string): void {
  const bufferedReports = ctx.earlyReports.get(agentId);
  if (bufferedReports && bufferedReports.length > 0) {
    ctx.earlyReports.delete(agentId);
    for (const buffered of bufferedReports) {
      ctx.enqueueReport(buffered);
    }
  }
}

async function waitAndStartQueuedHelper(
  ctx: HelperCrewContext,
  record: TrackedHelper,
  input: CallHelperInput,
): Promise<void> {
  const controller = record.queuedAbort;
  const serverSessionId = record.serverSessionId;
  if (!controller || !serverSessionId) return;
  let outcome: 'admitted' | 'cancelled' = 'admitted';
  if (ctx.waitHelperSlotCallback) {
    try {
      outcome = await ctx.waitHelperSlotCallback(serverSessionId, controller.signal);
    } catch (error) {
      ctx.onErrorCallback?.(error);
      outcome = 'cancelled';
    }
  }
  delete record.queuedAbort;
  if (
    outcome !== 'admitted' ||
    ctx.closed ||
    controller.signal.aborted ||
    record.state !== 'queued'
  ) {
    if (outcome === 'admitted') {
      reportPreUploadTermination(ctx, serverSessionId, 'interrupted', record);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    ctx.notifyReportWaiters();
    return;
  }
  let targetCwd = ctx.parentCwd;
  let branch: string | undefined;
  let worktreePath: string | undefined;
  let baseHead: string | undefined;
  let baselineSnapshot: GitSnapshot | undefined;
  if (record.workspaceMode === 'shared') {
    baselineSnapshot = await ctx.acquireSharedBaseline();
  } else {
    const created = await createHelperWorktree(
      ctx.gitExec,
      ctx.parentCwd,
      ctx.worktreeRoot,
      input.name ?? record.id,
    );
    if (!created.ok) {
      reportPreUploadTermination(ctx, serverSessionId, 'failed', record);
      record.state = 'closed';
      record.activeTurn = false;
      ctx.notifyReportWaiters();
      return;
    }
    targetCwd = created.worktreePath;
    worktreePath = created.worktreePath;
    branch = created.branch;
    baseHead = created.baseHead;
  }
  if (ctx.closed || controller.signal.aborted || record.state !== 'queued') {
    reportPreUploadTermination(ctx, serverSessionId, 'interrupted', record);
    if (record.workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    ctx.notifyReportWaiters();
    return;
  }
  const spawnOptions = buildHelperSpawnOptions({
    input,
    workspaceMode: record.workspaceMode,
    targetCwd,
    depth: ctx.depth,
    parentSessionId: ctx.parentSessionId,
    nameOverride: record.id,
  });
  let spawnResult: HelperSpawnResult;
  try {
    spawnResult = await ctx.subagents.spawn(spawnOptions);
  } catch (error) {
    reportPreUploadTermination(ctx, serverSessionId, 'failed', record);
    if (record.workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    record.state = 'closed';
    record.activeTurn = false;
    ctx.onErrorCallback?.(error);
    ctx.notifyReportWaiters();
    return;
  }
  if (spawnResult.kind === 'refused') {
    reportPreUploadTermination(ctx, serverSessionId, 'failed', record);
    if (record.workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    record.state = 'closed';
    record.activeTurn = false;
    ctx.notifyReportWaiters();
    return;
  }
  const agent = spawnResult.agent;
  if (ctx.closed || controller.signal.aborted || record.state !== 'queued') {
    await agent.close().catch(() => {});
    reportPreUploadTermination(ctx, serverSessionId, 'interrupted', record);
    if (record.workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    ctx.notifyReportWaiters();
    return;
  }
  const info = agent.info();
  ctx.agentIdToHelperId.set(agent.id, record.id);
  record.agentId = agent.id;
  record.sessionId = info.sessionId ?? agent.session?.id ?? record.sessionId;
  record.state = info.state ?? 'running';
  record.turns = info.turns ?? 0;
  record.cwd = targetCwd;
  record.hasSharedBaselineRef = record.workspaceMode === 'shared';
  if (branch !== undefined) record.branch = branch;
  if (worktreePath !== undefined) record.worktreePath = worktreePath;
  if (baseHead !== undefined) record.baseHead = baseHead;
  if (baselineSnapshot !== undefined) record.baselineSnapshot = baselineSnapshot;
  if (agent.session !== undefined && ctx.uploadHelperCallback) {
    record.upload = ctx.uploadHelperCallback({
      session: agent.session,
      runtime: agent.runtime,
      workspaceMode: record.workspaceMode,
      serverSessionId,
      stop: () => {
        void ctx.stopHelper(record.id).catch((error) => ctx.onErrorCallback?.(error));
      },
    });
  }
  replayBufferedReports(ctx, agent.id);
  ctx.notifyReportWaiters();
}

export async function callHelperImpl(
  ctx: HelperCrewContext,
  input: CallHelperInput,
): Promise<CallHelperResult> {
  if (ctx.closed) {
    return {
      ok: false,
      refused: true,
      code: 'crew_closed',
      reason: 'Helper crew manager is already closed.',
    };
  }
  if (ctx.depth >= ctx.maxDepth) {
    return {
      ok: false,
      refused: true,
      code: 'max_depth_exceeded',
      reason: `Helper spawning is limited to depth ${ctx.maxDepth}.`,
    };
  }
  if (ctx.admitHelperCallback) {
    const admission = await ctx.admitHelperCallback(input);
    if (!admission.allowed) {
      return {
        ok: false,
        refused: true,
        code: admission.code ?? 'admission_denied',
        reason: admission.reason,
      };
    }
  }
  const workspaceMode: HelperWorkspaceMode = input.workspaceMode ?? DEFAULT_HELPER_WORKSPACE_MODE;
  const registration = ctx.registerHelperCallback
    ? await ctx.registerHelperCallback({ runtime: input.runtime, workspaceMode })
    : undefined;
  if (ctx.closed) {
    reportPreUploadTermination(ctx, registration?.sessionId, 'interrupted');
    return {
      ok: false,
      refused: true,
      code: CLIENT_ERROR_CODES.sessionClosed,
      reason: 'Helper crew is closed.',
    };
  }
  if (registration?.queued === true) {
    const helperId = allocateHelperId(ctx, input.name, input.runtime);
    const queuedAbort = new AbortController();
    const queuedRecord: TrackedHelper = {
      id: helperId,
      runtime: input.runtime,
      sessionId: registration.sessionId,
      serverSessionId: registration.sessionId,
      state: 'queued',
      turns: 0,
      activeTurn: true,
      workspaceMode,
      cwd: ctx.parentCwd,
      hasSharedBaselineRef: false,
      sharedWrite: false,
      worktreeCleaned: false,
      queuedAbort,
      ...(input.name !== undefined ? { name: input.name } : {}),
    };
    ctx.helpers.set(helperId, queuedRecord);
    void waitAndStartQueuedHelper(ctx, queuedRecord, input);
    return {
      ok: true,
      helperId,
      sessionId: registration.sessionId,
      state: 'queued',
      workspaceMode,
      nextActions: callHelperNextActions(helperId),
    };
  }
  const serverSessionId = registration?.sessionId;
  let targetCwd = ctx.parentCwd;
  let branch: string | undefined;
  let worktreePath: string | undefined;
  let baseHead: string | undefined;
  let baselineSnapshot: GitSnapshot | undefined;
  if (workspaceMode === 'shared') {
    baselineSnapshot = await ctx.acquireSharedBaseline();
  } else {
    const created = await createHelperWorktree(
      ctx.gitExec,
      ctx.parentCwd,
      ctx.worktreeRoot,
      input.name,
    );
    if (!created.ok) {
      reportPreUploadTermination(ctx, serverSessionId, 'failed');
      return {
        ok: false,
        refused: true,
        code: 'worktree_create_failed',
        reason: created.error,
      };
    }
    targetCwd = created.worktreePath;
    worktreePath = created.worktreePath;
    branch = created.branch;
    baseHead = created.baseHead;
  }
  const spawnOptions = buildHelperSpawnOptions({
    input,
    workspaceMode,
    targetCwd,
    depth: ctx.depth,
    parentSessionId: ctx.parentSessionId,
  });
  let spawnResult: HelperSpawnResult;
  try {
    spawnResult = await ctx.subagents.spawn(spawnOptions);
  } catch (error) {
    reportPreUploadTermination(ctx, serverSessionId, 'failed');
    if (workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    throw error;
  }
  if (spawnResult.kind === 'refused') {
    reportPreUploadTermination(ctx, serverSessionId, 'failed');
    if (workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    return {
      ok: false,
      refused: true,
      code: spawnResult.code,
      reason: spawnResult.reason,
    };
  }
  const agent = spawnResult.agent;
  if (ctx.closed) {
    await agent.close().catch(() => {});
    reportPreUploadTermination(ctx, serverSessionId, 'interrupted');
    if (workspaceMode === 'shared') await ctx.releaseSharedBaseline(true);
    if (worktreePath && branch) {
      await cleanupHelperWorktree(ctx.gitExec, ctx.parentCwd, worktreePath, branch, true);
    }
    return {
      ok: false,
      refused: true,
      code: CLIENT_ERROR_CODES.sessionClosed,
      reason: 'Helper crew is closed.',
    };
  }
  const info = agent.info();
  const sessionId = info.sessionId ?? agent.session?.id ?? agent.id;
  const state = info.state ?? 'running';
  const name = input.name ?? agent.name ?? info.name;
  const upload =
    agent.session !== undefined
      ? ctx.uploadHelperCallback?.({
          session: agent.session,
          runtime: agent.runtime,
          workspaceMode,
          ...(serverSessionId !== undefined ? { serverSessionId } : {}),
          stop: () => {
            void ctx.stopHelper(agent.id).catch((error) => ctx.onErrorCallback?.(error));
          },
        })
      : undefined;
  ctx.agentIdToHelperId.set(agent.id, agent.id);
  ctx.helpers.set(agent.id, {
    id: agent.id,
    agentId: agent.id,
    runtime: agent.runtime,
    ...(serverSessionId !== undefined ? { serverSessionId } : {}),
    sessionId,
    state,
    turns: info.turns ?? 0,
    activeTurn: true,
    workspaceMode,
    cwd: targetCwd,
    hasSharedBaselineRef: workspaceMode === 'shared',
    sharedWrite: false,
    worktreeCleaned: false,
    ...(name !== undefined ? { name } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
    ...(baseHead !== undefined ? { baseHead } : {}),
    ...(baselineSnapshot !== undefined ? { baselineSnapshot } : {}),
    ...(upload !== undefined ? { upload } : {}),
  });
  replayBufferedReports(ctx, agent.id);
  return {
    ok: true,
    helperId: agent.id,
    sessionId,
    state,
    workspaceMode,
    ...(branch !== undefined ? { branch } : {}),
    nextActions: callHelperNextActions(agent.id),
  };
}
