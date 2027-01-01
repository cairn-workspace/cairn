import { describe, expect, it, vi } from 'vitest';
import {
  answerHelperImpl,
  handleSubagentReportImpl,
  listHelpersImpl,
  sendHelperImpl,
  waitHelpersImpl,
} from '../src/engine/oar/helper-crew/status-sync.js';
import type {
  GitExec,
  GitSnapshot,
  HelperCrewContext,
  HelperReportPayload,
  HelperSubagent,
  HelperSubagentInfo,
  HelperSubagentReport,
  HelperSubagents,
  TrackedHelper,
} from '../src/engine/oar/helper-crew/types.js';

function makeSnapshot(head = 'abc123'): GitSnapshot {
  return {
    isGitRepo: true,
    head,
    indexTree: 'tree123',
    status: '',
    entries: [],
    trackedPaths: new Set(),
    dirtyFiles: new Map(),
  };
}

function makeHelper(overrides: Partial<TrackedHelper> = {}): TrackedHelper {
  return {
    id: 'helper-1',
    runtime: 'codex',
    sessionId: 'sess-1',
    state: 'idle',
    turns: 1,
    activeTurn: false,
    workspaceMode: 'shared',
    cwd: '/tmp/work',
    hasSharedBaselineRef: false,
    sharedWrite: false,
    worktreeCleaned: false,
    ...overrides,
  };
}

function makeAgent(
  id: string,
  sendImpl: HelperSubagent['send'] = vi.fn(async () => ({ ok: true })),
): HelperSubagent {
  return {
    id,
    runtime: 'codex',
    info: () => ({ id, runtime: 'codex', sessionId: 'sess-1', state: 'idle', turns: 1 }),
    send: sendImpl,
    interrupt: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => {}),
  };
}

function makeContext(
  overrides: {
    helpers?: TrackedHelper[];
    agents?: HelperSubagent[];
    liveList?: HelperSubagentInfo[];
    gitExec?: GitExec;
    releaseSharedBaseline?: (restoreIfChanged: boolean) => Promise<boolean>;
    postHelperReport?: (report: HelperReportPayload) => Promise<void>;
    onReportCallback?: (report: HelperReportPayload) => Promise<void> | void;
    onErrorCallback?: (error: unknown) => void;
  } = {},
) {
  const helpers = new Map<string, TrackedHelper>();
  for (const h of overrides.helpers ?? []) helpers.set(h.id, h);
  const agentMap = new Map<string, HelperSubagent>();
  for (const a of overrides.agents ?? []) agentMap.set(a.id, a);
  const reportWaiters = new Set<() => void>();
  const acquireSharedBaseline = vi.fn<() => Promise<GitSnapshot>>(async () => makeSnapshot());
  const releaseSharedBaseline = vi.fn<(restoreIfChanged: boolean) => Promise<boolean>>(
    overrides.releaseSharedBaseline ?? (async () => false),
  );
  const notifyReportWaiters = vi.fn<() => void>(() => {
    for (const wake of reportWaiters) wake();
    reportWaiters.clear();
  });
  const subagents: HelperSubagents = {
    spawn: vi.fn(async () => ({ kind: 'refused' as const, code: 'disabled', reason: 'disabled' })),
    get: (id) => agentMap.get(id),
    list: () => overrides.liveList ?? Array.from(agentMap.values()).map((a) => a.info()),
    onReport: () => () => {},
    close: vi.fn(async () => {}),
  };
  const gitExec: GitExec =
    overrides.gitExec ?? vi.fn(async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 }));
  const ctx: HelperCrewContext = {
    parentSessionId: 'parent-1',
    parentCwd: '/tmp/parent',
    machineId: 'machine-1',
    depth: 0,
    maxDepth: 2,
    worktreeRoot: '/tmp/wt',
    subagents,
    gitExec,
    transport: overrides.postHelperReport
      ? { postHelperReport: overrides.postHelperReport }
      : undefined,
    onReportCallback: overrides.onReportCallback,
    onErrorCallback: overrides.onErrorCallback,
    helpers,
    helperMcpCleanups: [],
    agentIdToHelperId: new Map(),
    earlyReports: new Map(),
    reportWaiters,
    nextQueuedId: 1,
    closed: false,
    unsubscribeReport: () => {},
    acquireSharedBaseline,
    releaseSharedBaseline,
    enqueueReport: vi.fn(),
    notifyReportWaiters,
    flushReports: vi.fn(async () => {}),
    stopHelper: vi.fn(async (helperId) => ({
      ok: true,
      helperId,
      stopped: true,
      cleanedUp: false,
    })),
    agentFor: (helperId) => agentMap.get(helperId),
  };
  return { ctx, acquireSharedBaseline, releaseSharedBaseline, notifyReportWaiters };
}

describe('helper-crew status-sync', () => {
  it('sendHelperImpl handles unknown helper and acquires shared baseline on success', async () => {
    const empty = makeContext();
    expect(await sendHelperImpl(empty.ctx, 'missing', 'hi')).toEqual({
      ok: false,
      helperId: 'missing',
      mode: 'followup',
      error: 'Unknown helper: missing',
    });

    const helper = makeHelper({ id: 'h1', workspaceMode: 'shared', state: 'idle' });
    const send = vi.fn(async () => ({ accepted: true }));
    const { ctx, acquireSharedBaseline } = makeContext({
      helpers: [helper],
      agents: [makeAgent('h1', send)],
    });
    const res = await sendHelperImpl(ctx, 'h1', 'next step', 'steer');
    expect(res).toEqual({ ok: true, helperId: 'h1', mode: 'steer', result: { accepted: true } });
    expect(acquireSharedBaseline).toHaveBeenCalledTimes(1);
    expect(helper.hasSharedBaselineRef).toBe(true);
    expect(helper.state).toBe('running');
    expect(helper.activeTurn).toBe(true);
    expect(send).toHaveBeenCalledWith('next step', 'steer');
  });

  it('sendHelperImpl rolls back state and baseline on rejected or thrown send', async () => {
    const h1 = makeHelper({ id: 'h1', workspaceMode: 'shared', state: 'idle' });
    const rejected = makeContext({
      helpers: [h1],
      agents: [
        makeAgent(
          'h1',
          vi.fn(async () => ({ kind: 'rejected', reason: 'busy' })),
        ),
      ],
    });
    const res = await sendHelperImpl(rejected.ctx, 'h1', 'do it');
    expect(res).toEqual({
      ok: false,
      helperId: 'h1',
      mode: 'followup',
      result: { kind: 'rejected', reason: 'busy' },
      error: 'busy',
    });
    expect(h1.hasSharedBaselineRef).toBe(false);
    expect(h1.state).toBe('idle');
    expect(h1.activeTurn).toBe(false);
    expect(rejected.releaseSharedBaseline).toHaveBeenCalledWith(true);
    expect(rejected.notifyReportWaiters).toHaveBeenCalledTimes(1);

    const h2 = makeHelper({ id: 'h2', workspaceMode: 'shared', state: 'idle' });
    const thrown = makeContext({
      helpers: [h2],
      agents: [
        makeAgent(
          'h2',
          vi.fn(async () => {
            throw new Error('transport down');
          }),
        ),
      ],
    });
    await expect(sendHelperImpl(thrown.ctx, 'h2', 'ping')).rejects.toThrow('transport down');
    expect(h2.hasSharedBaselineRef).toBe(false);
    expect(h2.state).toBe('idle');
    expect(thrown.releaseSharedBaseline).toHaveBeenCalledWith(true);
    expect(thrown.notifyReportWaiters).toHaveBeenCalledTimes(1);
  });

  it('answerHelperImpl clears pendingQuestion on success and restores on failure', async () => {
    const empty = makeContext();
    expect(await answerHelperImpl(empty.ctx, 'ghost', 'yes')).toEqual({
      ok: false,
      helperId: 'ghost',
      answered: false,
      error: 'Unknown helper: ghost',
    });

    const h1 = makeHelper({
      id: 'h1',
      workspaceMode: 'worktree',
      pendingQuestion: 'Which branch?',
    });
    const send = vi.fn(async () => ({ ok: true }));
    const okCtx = makeContext({ helpers: [h1], agents: [makeAgent('h1', send)] });
    expect(await answerHelperImpl(okCtx.ctx, 'h1', 'main')).toEqual({
      ok: true,
      helperId: 'h1',
      answered: true,
      result: { ok: true },
    });
    expect(h1.pendingQuestion).toBeUndefined();
    expect(send).toHaveBeenCalledWith('main', 'followup');

    const h2 = makeHelper({
      id: 'h2',
      workspaceMode: 'shared',
      state: 'waiting',
      pendingQuestion: 'Confirm?',
    });
    const rejCtx = makeContext({
      helpers: [h2],
      agents: [
        makeAgent(
          'h2',
          vi.fn(async () => false),
        ),
      ],
    });
    const rej = await answerHelperImpl(rejCtx.ctx, 'h2', 'yes');
    expect(rej.ok).toBe(false);
    expect(rej.answered).toBe(false);
    expect(h2.pendingQuestion).toBe('Confirm?');
    expect(h2.state).toBe('waiting');
    expect(rejCtx.releaseSharedBaseline).toHaveBeenCalledWith(true);

    const h3 = makeHelper({
      id: 'h3',
      workspaceMode: 'shared',
      state: 'waiting',
      pendingQuestion: 'Proceed?',
    });
    const errCtx = makeContext({
      helpers: [h3],
      agents: [
        makeAgent(
          'h3',
          vi.fn(async () => {
            throw new Error('broken pipe');
          }),
        ),
      ],
    });
    await expect(answerHelperImpl(errCtx.ctx, 'h3', 'ok')).rejects.toThrow('broken pipe');
    expect(h3.pendingQuestion).toBe('Proceed?');
    expect(h3.state).toBe('waiting');
    expect(errCtx.releaseSharedBaseline).toHaveBeenCalledWith(true);
  });

  it('waitHelpersImpl settles closed targets, wakes on notify, and handles timeout', async () => {
    const hClosed = makeHelper({
      id: 'h1',
      state: 'running',
      activeTurn: true,
      workspaceMode: 'shared',
      hasSharedBaselineRef: true,
    });
    const closedAgent: HelperSubagent = {
      ...makeAgent('h1'),
      info: () => ({ id: 'h1', runtime: 'codex', sessionId: 'sess-1', state: 'closed', turns: 2 }),
    };
    const closedCtx = makeContext({
      helpers: [hClosed],
      agents: [closedAgent],
      releaseSharedBaseline: async () => true,
    });
    const res1 = await waitHelpersImpl(closedCtx.ctx, [' h1 ', 'h1', ''], 500);
    expect(res1.timedOut).toBe(false);
    expect(hClosed.state).toBe('closed');
    expect(hClosed.sharedWrite).toBe(true);
    expect(res1.reports[0]?.sharedWrite).toBe(true);

    const hWake = makeHelper({
      id: 'h2',
      state: 'running',
      activeTurn: true,
      workspaceMode: 'worktree',
    });
    const wakeCtx = makeContext({ helpers: [hWake] });
    setTimeout(() => {
      hWake.activeTurn = false;
      hWake.state = 'idle';
      hWake.latestReport = {
        helperId: 'h2',
        runtime: 'codex',
        sessionId: 'sess-1',
        state: 'idle',
        turn: 2,
        text: 'done',
        workspaceMode: 'worktree',
        sharedWrite: false,
      };
      wakeCtx.ctx.notifyReportWaiters();
    }, 15);
    const res2 = await waitHelpersImpl(wakeCtx.ctx, undefined, 2000);
    expect(res2.timedOut).toBe(false);
    expect(res2.reports[0]?.text).toBe('done');

    const hSlow = makeHelper({
      id: 'h3',
      state: 'running',
      activeTurn: true,
      workspaceMode: 'worktree',
    });
    const slowCtx = makeContext({ helpers: [hSlow] });
    const res3 = await waitHelpersImpl(slowCtx.ctx, ['h3'], 25);
    expect(res3.timedOut).toBe(true);
    expect(res3.pendingHelperIds).toEqual(['h3']);
  });

  it('listHelpersImpl merges live subagent fields while preserving stopped state', () => {
    const active = makeHelper({
      id: 'h1',
      name: 'worker-a',
      state: 'running',
      sessionId: 'old',
      turns: 1,
      branch: 'feat/a',
      pendingQuestion: 'Key?',
    });
    const stopped = makeHelper({ id: 'h2', state: 'stopped', sessionId: 's2', turns: 3 });
    const { ctx } = makeContext({
      helpers: [active, stopped],
      liveList: [
        { id: 'h1', runtime: 'codex', state: 'idle', sessionId: 'new', turns: 4 },
        { id: 'h2', runtime: 'codex', state: 'running', sessionId: 's2', turns: 4 },
      ],
    });
    expect(listHelpersImpl(ctx)).toEqual([
      {
        id: 'h1',
        name: 'worker-a',
        runtime: 'codex',
        sessionId: 'new',
        state: 'idle',
        turns: 4,
        workspaceMode: 'shared',
        branch: 'feat/a',
        sharedWrite: false,
        pendingQuestion: 'Key?',
      },
      {
        id: 'h2',
        runtime: 'codex',
        sessionId: 's2',
        state: 'stopped',
        turns: 4,
        workspaceMode: 'shared',
        sharedWrite: false,
      },
    ]);
  });

  it('handleSubagentReportImpl buffers early reports, handles shared/worktree reports, and forwards errors', async () => {
    const report: HelperSubagentReport = {
      id: 'agent-1',
      runtime: 'codex',
      sessionId: 'sess-9',
      turn: 3,
      outcome: 'completed',
      text: 'finished',
      endedAt: 1700000000000,
    };
    const early = makeContext();
    await handleSubagentReportImpl(early.ctx, report);
    expect(early.ctx.earlyReports.get('agent-1')).toEqual([report]);

    const shared = makeHelper({
      id: 'h1',
      workspaceMode: 'shared',
      state: 'running',
      activeTurn: true,
      hasSharedBaselineRef: true,
    });
    const postHelperReport = vi.fn(async () => {});
    const onReportCallback = vi.fn(async () => {});
    const sharedCtx = makeContext({
      helpers: [shared],
      releaseSharedBaseline: async () => true,
      postHelperReport,
      onReportCallback,
    });
    sharedCtx.ctx.agentIdToHelperId.set('agent-1', 'h1');
    await handleSubagentReportImpl(sharedCtx.ctx, report);
    expect(shared.sharedWrite).toBe(true);
    expect(shared.state).toBe('idle');
    expect(shared.activeTurn).toBe(false);
    expect(postHelperReport).toHaveBeenCalledTimes(1);
    expect(onReportCallback).toHaveBeenCalledTimes(1);

    const wt = makeHelper({
      id: 'h-wt',
      workspaceMode: 'worktree',
      worktreePath: '/tmp/wt/h-wt',
      baseHead: 'base111',
      branch: 'helper/h-wt',
      state: 'running',
      activeTurn: true,
    });
    const received: HelperReportPayload[] = [];
    const wtCtx = makeContext({
      helpers: [wt],
      gitExec: vi.fn<GitExec>(async (args) =>
        args[0] === 'rev-parse'
          ? { ok: true, stdout: 'deadbeef\n', stderr: '', exitCode: 0 }
          : { ok: true, stdout: ' 1 file changed\n', stderr: '', exitCode: 0 },
      ),
      onReportCallback: (p) => {
        received.push(p);
      },
    });
    await handleSubagentReportImpl(wtCtx.ctx, { ...report, id: 'h-wt' });
    expect(received[0]?.headSha).toBe('deadbeef');
    expect(received[0]?.diffstat).toBe('1 file changed');

    const failing = makeHelper({
      id: 'h-err',
      workspaceMode: 'shared',
      state: 'running',
      activeTurn: true,
      hasSharedBaselineRef: true,
    });
    const onErrorCallback = vi.fn();
    const errCtx = makeContext({
      helpers: [failing],
      releaseSharedBaseline: async () => {
        throw new Error('git fail');
      },
      onErrorCallback,
    });
    await handleSubagentReportImpl(errCtx.ctx, { ...report, id: 'h-err' });
    expect(onErrorCallback).toHaveBeenCalledTimes(1);
    expect(failing.activeTurn).toBe(false);
    expect(failing.latestReport?.helperId).toBe('h-err');
  });
});
