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
    try {
      await agent.close();
    } catch (error) {
      console.warn(
        `[cairn-daemon] helper-reclaim: close failed for helper ${helperId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  let cleanedUp = false;
  if (record) {
    if (record.upload) {
      try {
        record.upload.end();
      } catch (error) {
        console.warn(
          `[cairn-daemon] helper-reclaim: upload.end failed for helper ${helperId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      reportPreUploadTermination(ctx, record.serverSessionId, 'interrupted', record);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    delete record.pendingQuestion;
    if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      try {
        const wrote = await ctx.releaseSharedBaseline(true);
        if (wrote) record.sharedWrite = true;
      } catch (error) {
        console.warn(
          `[cairn-daemon] helper-reclaim: releaseSharedBaseline failed for helper ${helperId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (
      cleanupWorktree &&
      record.workspaceMode === 'worktree' &&
      record.worktreePath &&
      record.branch &&
      !record.worktreeCleaned
    ) {
      try {
        await cleanupHelperWorktree(
          ctx.gitExec,
          ctx.parentCwd,
          record.worktreePath,
          record.branch,
          true,
        );
        record.worktreeCleaned = true;
        cleanedUp = true;
      } catch (error) {
        console.warn(
          `[cairn-daemon] helper-reclaim: cleanupHelperWorktree failed for helper ${helperId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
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
  try {
    await ctx.subagents.close();
  } catch (error) {
    console.warn(
      `[cairn-daemon] helper-reclaim: subagents.close failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await Promise.allSettled(
    ctx.helperMcpCleanups.splice(0).map((cleanup) => Promise.resolve(cleanup())),
  );
  for (const record of ctx.helpers.values()) {
    if (record.upload) {
      try {
        record.upload.end();
      } catch (error) {
        console.warn(
          `[cairn-daemon] helper-reclaim: upload.end failed for helper ${record.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      reportPreUploadTermination(ctx, record.serverSessionId, 'interrupted', record);
    }
    record.state = 'stopped';
    record.activeTurn = false;
    if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      try {
        await ctx.releaseSharedBaseline(true);
      } catch (error) {
        console.warn(
          `[cairn-daemon] helper-reclaim: releaseSharedBaseline failed for helper ${record.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (
      record.workspaceMode === 'worktree' &&
      record.worktreePath &&
      record.branch &&
      !record.worktreeCleaned
    ) {
      try {
        await cleanupHelperWorktree(
          ctx.gitExec,
          ctx.parentCwd,
          record.worktreePath,
          record.branch,
          true,
        );
        record.worktreeCleaned = true;
      } catch (error) {
        console.warn(
          `[cairn-daemon] helper-reclaim: cleanupHelperWorktree failed for helper ${record.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  ctx.earlyReports.clear();
  ctx.notifyReportWaiters();
}
