import { cleanupHelperWorktree } from './git-workspace.js';
import { reportPreUploadTermination } from './launch.js';
import type { HelperCrewContext, MergeHelperResult, StopHelperResult } from './types.js';

export async function mergeHelperImpl(
  ctx: HelperCrewContext,
  helperId: string,
  cleanup = false,
): Promise<MergeHelperResult> {
  const record = ctx.helpers.get(helperId);
  if (!record) {
    return { ok: false, helperId, merged: false, error: `Unknown helper: ${helperId}` };
  }
  if (record.workspaceMode !== 'worktree' || !record.branch || !record.worktreePath) {
    return {
      ok: false,
      helperId,
      merged: false,
      error: `Helper ${helperId} is not running in worktree mode.`,
    };
  }

  if (!record.worktreeCleaned) {
    const helperStatus = await ctx.gitExec(['status', '--porcelain'], record.worktreePath);
    if (!helperStatus.ok) {
      return {
        ok: false,
        helperId,
        merged: false,
        branch: record.branch,
        error: helperStatus.stderr.trim() || 'Failed to inspect helper worktree status.',
      };
    }
    if (helperStatus.stdout.trim().length > 0) {
      return {
        ok: false,
        helperId,
        merged: false,
        branch: record.branch,
        error: 'Helper worktree has uncommitted changes; commit or discard them before merging.',
      };
    }
  }

  const parentStatus = await ctx.gitExec(['status', '--porcelain'], ctx.parentCwd);
  if (!parentStatus.ok) {
    return {
      ok: false,
      helperId,
      merged: false,
      branch: record.branch,
      error: parentStatus.stderr.trim() || 'Failed to inspect parent workspace status.',
    };
  }
  if (parentStatus.stdout.trim().length > 0) {
    return {
      ok: false,
      helperId,
      merged: false,
      branch: record.branch,
      error: 'Parent workspace has uncommitted changes; commit or stash them before merging.',
    };
  }

  const mergeRes = await ctx.gitExec(['merge', '--no-edit', record.branch], ctx.parentCwd);
  if (!mergeRes.ok) {
    await ctx.gitExec(['merge', '--abort'], ctx.parentCwd);
    return {
      ok: false,
      helperId,
      merged: false,
      branch: record.branch,
      conflict: true,
      error:
        mergeRes.stderr.trim() ||
        mergeRes.stdout.trim() ||
        `Failed to merge branch ${record.branch}.`,
    };
  }

  const headRes = await ctx.gitExec(['rev-parse', 'HEAD'], ctx.parentCwd);
  const headSha = headRes.ok ? headRes.stdout.trim() : undefined;

  let cleanedUp = false;
  if (cleanup && !record.worktreeCleaned) {
    await cleanupHelperWorktree(
      ctx.gitExec,
      ctx.parentCwd,
      record.worktreePath,
      record.branch,
      false,
    );
    record.worktreeCleaned = true;
    cleanedUp = true;
  }

  return {
    ok: true,
    helperId,
    merged: true,
    branch: record.branch,
    cleanedUp,
    ...(headSha !== undefined ? { headSha } : {}),
  };
}

export async function stopHelperImpl(
  ctx: HelperCrewContext,
  helperId: string,
  cleanupWorktree = false,
): Promise<StopHelperResult> {
  const record = ctx.helpers.get(helperId);
  const agent = ctx.agentFor(helperId);
  record?.queuedAbort?.abort();
  if (record) delete record.queuedAbort;
  if (!record && !agent) {
    return {
      ok: false,
      helperId,
      stopped: false,
      cleanedUp: false,
      error: `Unknown helper: ${helperId}`,
    };
  }
  if (agent) {
    try {
      await agent.interrupt();
    } catch (error) {
      console.warn(
        `[cairn-daemon] helper-reclaim: interrupt failed for helper ${helperId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await agent.close();
  }
  let cleanedUp = false;
  if (record) {
    if (record.upload) {
      record.upload.end();
    } else {
      reportPreUploadTermination(ctx, record.serverSessionId, 'interrupted', record);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    delete record.pendingQuestion;
    if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      const wrote = await ctx.releaseSharedBaseline(true);
      if (wrote) record.sharedWrite = true;
    }
    if (
      cleanupWorktree &&
      record.workspaceMode === 'worktree' &&
      record.worktreePath &&
      record.branch &&
      !record.worktreeCleaned
    ) {
      await cleanupHelperWorktree(
        ctx.gitExec,
        ctx.parentCwd,
        record.worktreePath,
        record.branch,
        true,
      );
      record.worktreeCleaned = true;
      cleanedUp = true;
    }
  }
  ctx.notifyReportWaiters();
  return { ok: true, helperId, stopped: true, cleanedUp };
}

export async function closeAllImpl(ctx: HelperCrewContext): Promise<void> {
  if (ctx.closed) return;
  ctx.closed = true;
  ctx.unsubscribeReport();
  ctx.notifyReportWaiters();
  for (const record of ctx.helpers.values()) {
    record.queuedAbort?.abort();
    delete record.queuedAbort;
  }
  await ctx.subagents.close();
  await Promise.allSettled(
    ctx.helperMcpCleanups.splice(0).map((cleanup) => Promise.resolve(cleanup())),
  );
  for (const record of ctx.helpers.values()) {
    if (record.upload) {
      record.upload.end();
    } else {
      reportPreUploadTermination(ctx, record.serverSessionId, 'interrupted', record);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      await ctx.releaseSharedBaseline(true);
    }
    if (
      record.workspaceMode === 'worktree' &&
      record.worktreePath &&
      record.branch &&
      !record.worktreeCleaned
    ) {
      await cleanupHelperWorktree(
        ctx.gitExec,
        ctx.parentCwd,
        record.worktreePath,
        record.branch,
        true,
      );
      record.worktreeCleaned = true;
    }
  }
  ctx.earlyReports.clear();
  ctx.notifyReportWaiters();
}
