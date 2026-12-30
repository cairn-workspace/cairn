import { isRejectedSendResult } from './readonly-runtime.js';
import {
  type AnswerHelperResult,
  DEFAULT_WAIT_HELPERS_TIMEOUT_MS,
  type HelperCrewContext,
  type HelperNextAction,
  type HelperReportPayload,
  type HelperSendMode,
  type HelperSubagentInfo,
  type HelperSubagentReport,
  type HelperSummary,
  type SendHelperResult,
  type TrackedHelper,
  type WaitHelperEntry,
  type WaitHelpersResult,
} from './types.js';

function waitHelpersNextActions(
  reports: readonly WaitHelperEntry[],
  pendingHelperIds: readonly string[],
): readonly HelperNextAction[] {
  const pendingSet = new Set(pendingHelperIds);
  const actions: HelperNextAction[] = [];
  for (const report of reports) {
    if (report.pendingQuestion !== undefined) {
      actions.push({
        tool: 'answer_helper',
        helperId: report.helperId,
        reason: 'Answer the pending helper question so this helper can continue.',
        discovery: 'mcp_search_tools',
      });
    }
    if (report.state === 'stopped' || report.state === 'closed') continue;
    if (report.workspaceMode === 'worktree' && report.branch !== undefined) {
      actions.push({
        tool: 'merge_helper',
        helperId: report.helperId,
        reason:
          'Merge this worktree helper branch into the parent Worker local worktree (never into main).',
      });
    }
    actions.push({
      tool: 'send_helper',
      helperId: report.helperId,
      reason: 'Send a follow-up or steer instruction to iterate with this helper.',
      discovery: 'mcp_search_tools',
    });
    if (pendingSet.has(report.helperId)) {
      actions.push({
        tool: 'stop_helper',
        helperId: report.helperId,
        reason: 'Interrupt and close this still-running helper if it is stuck or no longer needed.',
        discovery: 'mcp_search_tools',
      });
    }
  }
  return actions;
}

export async function sendHelperImpl(
  ctx: HelperCrewContext,
  helperId: string,
  message: string,
  mode: HelperSendMode = 'followup',
): Promise<SendHelperResult> {
  const agent = ctx.agentFor(helperId);
  const record = ctx.helpers.get(helperId);
  if (!agent || !record) {
    return { ok: false, helperId, mode, error: `Unknown helper: ${helperId}` };
  }
  const prevState = record.state;
  const prevActiveTurn = record.activeTurn;
  const prevBaseline = record.baselineSnapshot;
  let acquiredHere = false;
  if (record.workspaceMode === 'shared' && !record.hasSharedBaselineRef) {
    record.baselineSnapshot = await ctx.acquireSharedBaseline();
    record.hasSharedBaselineRef = true;
    acquiredHere = true;
  }
  record.state = 'running';
  record.activeTurn = true;
  let result: unknown;
  try {
    result = await agent.send(message, mode);
  } catch (error) {
    if (acquiredHere && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      await ctx.releaseSharedBaseline(true);
      if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
      else delete record.baselineSnapshot;
    }
    record.state = prevState;
    record.activeTurn = prevActiveTurn;
    ctx.notifyReportWaiters();
    throw error;
  }
  if (!result || isRejectedSendResult(result)) {
    if (acquiredHere && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      await ctx.releaseSharedBaseline(true);
      if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
      else delete record.baselineSnapshot;
    }
    record.state = prevState;
    record.activeTurn = prevActiveTurn;
    ctx.notifyReportWaiters();
    return {
      ok: false,
      helperId,
      mode,
      result,
      error: isRejectedSendResult(result)
        ? (result.reason ?? result.code ?? 'Helper send was rejected.')
        : 'Helper send returned no result.',
    };
  }
  return { ok: true, helperId, mode, result };
}

export async function answerHelperImpl(
  ctx: HelperCrewContext,
  helperId: string,
  answer: string,
): Promise<AnswerHelperResult> {
  const agent = ctx.subagents.get(helperId);
  const record = ctx.helpers.get(helperId);
  if (!agent || !record) {
    return { ok: false, helperId, answered: false, error: `Unknown helper: ${helperId}` };
  }
  const prevState = record.state;
  const prevActiveTurn = record.activeTurn;
  const prevBaseline = record.baselineSnapshot;
  const prevPendingQuestion = record.pendingQuestion;
  delete record.pendingQuestion;
  let acquiredHere = false;
  if (record.workspaceMode === 'shared' && !record.hasSharedBaselineRef) {
    record.baselineSnapshot = await ctx.acquireSharedBaseline();
    record.hasSharedBaselineRef = true;
    acquiredHere = true;
  }
  record.state = 'running';
  record.activeTurn = true;
  let result: unknown;
  try {
    result = await agent.send(answer, 'followup');
  } catch (error) {
    if (acquiredHere && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      await ctx.releaseSharedBaseline(true);
      if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
      else delete record.baselineSnapshot;
    }
    record.state = prevState;
    record.activeTurn = prevActiveTurn;
    if (prevPendingQuestion !== undefined) record.pendingQuestion = prevPendingQuestion;
    ctx.notifyReportWaiters();
    throw error;
  }
  if (!result || isRejectedSendResult(result)) {
    if (acquiredHere && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      await ctx.releaseSharedBaseline(true);
      if (prevBaseline !== undefined) record.baselineSnapshot = prevBaseline;
      else delete record.baselineSnapshot;
    }
    record.state = prevState;
    record.activeTurn = prevActiveTurn;
    if (prevPendingQuestion !== undefined) record.pendingQuestion = prevPendingQuestion;
    ctx.notifyReportWaiters();
    return {
      ok: false,
      helperId,
      answered: false,
      result,
      error: isRejectedSendResult(result)
        ? (result.reason ?? result.code ?? 'Helper answer was rejected.')
        : 'Helper answer returned no result.',
    };
  }
  return { ok: true, helperId, answered: true, result };
}

async function settleClosedTargets(
  ctx: HelperCrewContext,
  targets: readonly TrackedHelper[],
): Promise<void> {
  for (const target of targets) {
    if (!target.activeTurn || target.state === 'stopped' || target.state === 'closed') continue;
    const liveState = ctx.subagents.get(target.agentId ?? target.id)?.info().state;
    if (liveState === 'closed') {
      target.state = 'closed';
      target.activeTurn = false;
      if (target.workspaceMode === 'shared' && target.hasSharedBaselineRef) {
        target.hasSharedBaselineRef = false;
        const wrote = await ctx.releaseSharedBaseline(true);
        if (wrote) target.sharedWrite = true;
      }
    }
  }
}

export async function waitHelpersImpl(
  ctx: HelperCrewContext,
  helperIds?: readonly string[],
  timeoutMs = DEFAULT_WAIT_HELPERS_TIMEOUT_MS,
): Promise<WaitHelpersResult> {
  const normalizedIds =
    helperIds !== undefined && helperIds.length > 0
      ? [...new Set(helperIds.map((id) => id.trim()).filter((id) => id !== ''))]
      : null;

  const selectTargets = (): TrackedHelper[] => {
    if (normalizedIds !== null) {
      return normalizedIds
        .map((id) => ctx.helpers.get(id))
        .filter((item): item is TrackedHelper => item !== undefined);
    }
    return [...ctx.helpers.values()];
  };

  const isPending = (t: TrackedHelper): boolean =>
    t.activeTurn && t.state !== 'stopped' && t.state !== 'closed';
  const hasPending = (targets: readonly TrackedHelper[]): boolean => targets.some(isPending);

  const safeTimeoutMs = Math.max(0, timeoutMs);
  const deadline = Date.now() + safeTimeoutMs;

  await ctx.flushReports();
  let targets = selectTargets();
  await settleClosedTargets(ctx, targets);
  while (!ctx.closed && hasPending(targets)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        ctx.reportWaiters.delete(onNotify);
        resolve();
      }, remaining);
      const onNotify = () => {
        clearTimeout(timer);
        ctx.reportWaiters.delete(onNotify);
        resolve();
      };
      ctx.reportWaiters.add(onNotify);
    });
    await ctx.flushReports();
    targets = selectTargets();
    await settleClosedTargets(ctx, targets);
  }

  const pendingHelperIds = targets.filter(isPending).map((t) => t.id);
  const reports: WaitHelperEntry[] = targets.map((t) => {
    if (t.latestReport !== undefined) {
      return {
        ...t.latestReport,
        state: t.state,
        sharedWrite: t.sharedWrite,
        ...(t.pendingQuestion !== undefined ? { pendingQuestion: t.pendingQuestion } : {}),
      };
    }
    return {
      helperId: t.id,
      runtime: t.runtime,
      sessionId: t.sessionId,
      state: t.state,
      turn: t.turns,
      workspaceMode: t.workspaceMode,
      sharedWrite: t.sharedWrite,
      ...(t.name !== undefined ? { name: t.name } : {}),
      ...(t.branch !== undefined ? { branch: t.branch } : {}),
      ...(t.pendingQuestion !== undefined ? { pendingQuestion: t.pendingQuestion } : {}),
    };
  });

  return {
    ok: true,
    timedOut: pendingHelperIds.length > 0,
    pendingHelperIds,
    reports,
    nextActions: waitHelpersNextActions(reports, pendingHelperIds),
  };
}

export function listHelpersImpl(ctx: HelperCrewContext): readonly HelperSummary[] {
  const liveById = new Map<string, HelperSubagentInfo>();
  for (const info of ctx.subagents.list()) liveById.set(info.id, info);

  const result: HelperSummary[] = [];
  for (const record of ctx.helpers.values()) {
    const live = liveById.get(record.agentId ?? record.id);
    const state = record.state === 'stopped' ? 'stopped' : (live?.state ?? record.state);
    result.push({
      id: record.id,
      runtime: record.runtime,
      sessionId: live?.sessionId ?? record.sessionId,
      state,
      turns: live?.turns ?? record.turns,
      workspaceMode: record.workspaceMode,
      sharedWrite: record.sharedWrite,
      ...(record.name !== undefined ? { name: record.name } : {}),
      ...(record.branch !== undefined ? { branch: record.branch } : {}),
      ...(record.pendingQuestion !== undefined ? { pendingQuestion: record.pendingQuestion } : {}),
    });
  }
  return result;
}

export async function handleSubagentReportImpl(
  ctx: HelperCrewContext,
  report: HelperSubagentReport,
): Promise<void> {
  const helperId = ctx.agentIdToHelperId.get(report.id) ?? report.id;
  const record = ctx.helpers.get(helperId);
  if (!record) {
    const list = ctx.earlyReports.get(report.id) ?? [];
    list.push(report);
    ctx.earlyReports.set(report.id, list);
    return;
  }

  let sharedWrite = false;
  let branch: string | undefined;
  let headSha: string | undefined;
  let diffstat: string | undefined;

  record.turns = Math.max(record.turns, report.turn);
  record.sessionId = report.sessionId;
  if (record.state !== 'stopped') record.state = 'idle';

  try {
    if (record.workspaceMode === 'shared' && record.hasSharedBaselineRef) {
      record.hasSharedBaselineRef = false;
      sharedWrite = await ctx.releaseSharedBaseline(true);
      if (sharedWrite) record.sharedWrite = true;
    } else if (record.workspaceMode === 'worktree' && record.worktreePath) {
      branch = record.branch;
      const headRes = await ctx.gitExec(['rev-parse', 'HEAD'], record.worktreePath);
      if (headRes.ok) headSha = headRes.stdout.trim();
      if (record.baseHead && headSha) {
        const statRes = await ctx.gitExec(
          ['diff', '--stat', `${record.baseHead}..${headSha}`],
          record.worktreePath,
        );
        if (statRes.ok) diffstat = statRes.stdout.trim();
      }
    }
  } catch (error) {
    ctx.onErrorCallback?.(error);
  } finally {
    record.latestReport = {
      helperId: report.id,
      runtime: report.runtime,
      sessionId: report.sessionId,
      state: record.state,
      turn: report.turn,
      outcome: report.outcome,
      text: report.text,
      endedAt: report.endedAt,
      workspaceMode: record.workspaceMode,
      sharedWrite: record.sharedWrite,
      ...(report.name !== undefined ? { name: report.name } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(headSha !== undefined ? { headSha } : {}),
      ...(diffstat !== undefined ? { diffstat } : {}),
    };
    record.activeTurn = false;
  }

  const payload: HelperReportPayload = {
    parentSessionId: ctx.parentSessionId,
    helperId: report.id,
    runtime: report.runtime,
    sessionId: report.sessionId,
    turn: report.turn,
    outcome: report.outcome,
    text: report.text,
    endedAt: report.endedAt,
    workspaceMode: record.workspaceMode,
    sharedWrite,
    ...(ctx.machineId !== undefined ? { machineId: ctx.machineId } : {}),
    ...(report.name !== undefined ? { name: report.name } : {}),
    ...(report.log !== undefined ? { log: report.log } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(diffstat !== undefined ? { diffstat } : {}),
  };

  if (ctx.transport?.postHelperReport) {
    await ctx.transport.postHelperReport(payload);
  }
  if (ctx.onReportCallback) {
    await ctx.onReportCallback(payload);
  }
}
