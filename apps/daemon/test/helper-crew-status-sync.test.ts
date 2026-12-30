import { describe, expect, it } from 'vitest';
import { waitHelpersImpl } from '../src/runtime/oar/helper-crew/status-sync.js';
import type { HelperCrewContext, TrackedHelper } from '../src/runtime/oar/helper-crew/types.js';

function makeContext(helpers: readonly TrackedHelper[]): HelperCrewContext {
  return {
    parentSessionId: 'parent-1',
    parentCwd: '/tmp/parent',
    depth: 0,
    maxDepth: 2,
    worktreeRoot: '/tmp/wt',
    subagents: {
      spawn: async () => ({ kind: 'refused', code: 'stub', reason: 'stub' }),
      get: () => undefined,
      list: () => [],
      onReport: () => () => {},
      close: async () => {},
    },
    gitExec: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
    helpers: new Map(helpers.map((h) => [h.id, h])),
    helperMcpCleanups: [],
    agentIdToHelperId: new Map(),
    earlyReports: new Map(),
    reportWaiters: new Set(),
    nextQueuedId: 1,
    closed: false,
    unsubscribeReport: () => {},
    acquireSharedBaseline: async () => ({
      isGitRepo: false,
      head: 'abc',
      status: '',
      indexTree: '',
      entries: [],
      trackedPaths: new Set(),
      dirtyFiles: new Map(),
    }),
    releaseSharedBaseline: async () => false,
    enqueueReport: () => {},
    notifyReportWaiters: () => {},
    flushReports: async () => {},
    stopHelper: async (helperId) => ({ ok: true, helperId, stopped: true, cleanedUp: false }),
    agentFor: () => undefined,
  };
}

describe('helper-crew status-sync waitHelpersImpl', () => {
  it('propagates pendingQuestion and computes nextActions across latestReport, fallback, worktree, and stopped/closed states', async () => {
    const worktreeWithReportAndQuestion: TrackedHelper = {
      id: 'h-worktree-q',
      runtime: 'codex',
      sessionId: 'sess-1',
      state: 'waiting_question',
      turns: 1,
      activeTurn: false,
      workspaceMode: 'worktree',
      cwd: '/tmp/wt/1',
      branch: 'helper/branch-1',
      hasSharedBaselineRef: false,
      sharedWrite: false,
      pendingQuestion: 'Which API version?',
      worktreeCleaned: false,
      latestReport: {
        helperId: 'h-worktree-q',
        runtime: 'codex',
        sessionId: 'sess-1',
        state: 'waiting_question',
        turn: 1,
        workspaceMode: 'worktree',
        sharedWrite: false,
        branch: 'helper/branch-1',
      },
    };
    const stoppedWorktreeWithReport: TrackedHelper = {
      id: 'h-stopped',
      runtime: 'codex',
      sessionId: 'sess-2',
      state: 'stopped',
      turns: 1,
      activeTurn: false,
      workspaceMode: 'worktree',
      cwd: '/tmp/wt/2',
      branch: 'helper/branch-2',
      hasSharedBaselineRef: false,
      sharedWrite: false,
      worktreeCleaned: true,
      latestReport: {
        helperId: 'h-stopped',
        runtime: 'codex',
        sessionId: 'sess-2',
        state: 'stopped',
        turn: 1,
        workspaceMode: 'worktree',
        sharedWrite: false,
        branch: 'helper/branch-2',
      },
    };
    const fallbackWithQuestion: TrackedHelper = {
      id: 'h-fallback-q',
      runtime: 'codex',
      sessionId: 'sess-3',
      state: 'waiting_question',
      turns: 0,
      activeTurn: false,
      workspaceMode: 'shared',
      cwd: '/tmp/parent',
      hasSharedBaselineRef: false,
      sharedWrite: false,
      pendingQuestion: 'Need credentials?',
      worktreeCleaned: false,
    };
    const fallbackClosedNoQuestion: TrackedHelper = {
      id: 'h-closed',
      runtime: 'codex',
      sessionId: 'sess-4',
      state: 'closed',
      turns: 0,
      activeTurn: false,
      workspaceMode: 'shared',
      cwd: '/tmp/parent',
      hasSharedBaselineRef: false,
      sharedWrite: false,
      worktreeCleaned: false,
    };

    const res = await waitHelpersImpl(
      makeContext([
        worktreeWithReportAndQuestion,
        stoppedWorktreeWithReport,
        fallbackWithQuestion,
        fallbackClosedNoQuestion,
      ]),
      undefined,
      0,
    );

    expect(res.ok).toBe(true);
    const byId = new Map(res.reports.map((r) => [r.helperId, r]));
    expect(byId.get('h-worktree-q')?.pendingQuestion).toBe('Which API version?');
    expect('pendingQuestion' in (byId.get('h-stopped') ?? {})).toBe(false);
    expect(byId.get('h-fallback-q')?.pendingQuestion).toBe('Need credentials?');
    expect('pendingQuestion' in (byId.get('h-closed') ?? {})).toBe(false);

    const actionsFor = (id: string) =>
      res.nextActions.filter((a) => a.helperId === id).map((a) => a.tool);
    expect(actionsFor('h-worktree-q')).toEqual(['answer_helper', 'merge_helper', 'send_helper']);
    expect(actionsFor('h-stopped')).toEqual([]);
    expect(actionsFor('h-fallback-q')).toEqual(['answer_helper', 'send_helper']);
    expect(actionsFor('h-closed')).toEqual([]);
  });
});
