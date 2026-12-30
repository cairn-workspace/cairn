import { describe, expect, test, vi } from 'vitest';
import { closeAllImpl, stopHelperImpl } from '../src/engine/oar/helper-crew/reclaim.js';
import type {
  GitExec,
  HelperCrewContext,
  HelperSubagent,
  TrackedHelper,
} from '../src/engine/oar/helper-crew/types.js';

function makeContext(overrides: Partial<HelperCrewContext> = {}): HelperCrewContext {
  const gitExec: GitExec = async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 });
  return {
    parentSessionId: 'parent-1',
    parentCwd: '/tmp/parent',
    depth: 0,
    maxDepth: 1,
    worktreeRoot: '/tmp/wt',
    subagents: {
      spawn: async () => ({ kind: 'refused', code: 'x', reason: 'x' }),
      get: () => undefined,
      list: () => [],
      onReport: () => () => {},
      close: async () => {},
    },
    gitExec,
    helpers: new Map(),
    helperMcpCleanups: [],
    agentIdToHelperId: new Map(),
    earlyReports: new Map(),
    reportWaiters: new Set(),
    nextQueuedId: 1,
    closed: false,
    unsubscribeReport: () => {},
    acquireSharedBaseline: async () => ({
      isGitRepo: true,
      head: 'abc',
      indexTree: null,
      status: '',
      entries: [],
      trackedPaths: new Set(),
      dirtyFiles: new Map(),
    }),
    releaseSharedBaseline: async () => false,
    enqueueReport: () => {},
    notifyReportWaiters: vi.fn(),
    flushReports: async () => {},
    stopHelper: async () => ({ ok: true, helperId: '', stopped: true, cleanedUp: false }),
    agentFor: () => undefined,
    ...overrides,
  };
}

function makeHelper(id: string, overrides: Partial<TrackedHelper> = {}): TrackedHelper {
  return {
    id,
    runtime: 'codex',
    sessionId: `sess-${id}`,
    state: 'running',
    turns: 1,
    activeTurn: true,
    workspaceMode: 'worktree',
    cwd: `/tmp/wt/${id}`,
    branch: `cairn/helper/${id}`,
    worktreePath: `/tmp/wt/${id}`,
    hasSharedBaselineRef: false,
    sharedWrite: false,
    worktreeCleaned: false,
    upload: {
      settled: () => Promise.resolve(),
      end: vi.fn(),
    },
    ...overrides,
  };
}

describe('helper-crew reclaim teardown resilience', () => {
  test('stopHelperImpl still ends upload, cleans worktree, and notifies waiters when agent.close throws', async () => {
    const helper = makeHelper('h1');
    const gitCalls: string[][] = [];
    const failingAgent: HelperSubagent = {
      id: 'h1',
      runtime: 'codex',
      info: () => ({ id: 'h1', runtime: 'codex' }),
      send: async () => ({}),
      interrupt: async () => ({}),
      close: async () => {
        throw new Error('transport closed');
      },
    };
    const notify = vi.fn();
    const ctx = makeContext({
      helpers: new Map([['h1', helper]]),
      agentFor: () => failingAgent,
      gitExec: async (args) => {
        gitCalls.push([...args]);
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
      notifyReportWaiters: notify,
    });

    const res = await stopHelperImpl(ctx, 'h1', true);

    expect(res.ok).toBe(true);
    expect(res.stopped).toBe(true);
    expect(res.cleanedUp).toBe(true);
    expect(helper.state).toBe('stopped');
    expect(helper.activeTurn).toBe(false);
    expect(helper.worktreeCleaned).toBe(true);
    expect(helper.upload?.end).toHaveBeenCalledTimes(1);
    expect(gitCalls.some((a) => a[0] === 'worktree' && a[1] === 'remove')).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('closeAllImpl still runs MCP cleanups and helper worktree teardown when subagents.close throws', async () => {
    const helper = makeHelper('h1');
    const mcpCleanup = vi.fn(async () => {});
    const gitCalls: string[][] = [];
    const notify = vi.fn();
    const ctx = makeContext({
      helpers: new Map([['h1', helper]]),
      helperMcpCleanups: [mcpCleanup],
      subagents: {
        spawn: async () => ({ kind: 'refused', code: 'x', reason: 'x' }),
        get: () => undefined,
        list: () => [],
        onReport: () => () => {},
        close: async () => {
          throw new Error('subagents close failed');
        },
      },
      gitExec: async (args) => {
        gitCalls.push([...args]);
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
      notifyReportWaiters: notify,
    });
    ctx.earlyReports.set('h1', []);

    await closeAllImpl(ctx);

    expect(mcpCleanup).toHaveBeenCalledTimes(1);
    expect(helper.upload?.end).toHaveBeenCalledTimes(1);
    expect(helper.state).toBe('stopped');
    expect(helper.worktreeCleaned).toBe(true);
    expect(gitCalls.some((a) => a[0] === 'worktree' && a[1] === 'remove')).toBe(true);
    expect(ctx.earlyReports.size).toBe(0);
    expect(notify).toHaveBeenCalled();
  });

  test('closeAllImpl continues cleaning subsequent helpers when an earlier helper worktree cleanup throws', async () => {
    const h1 = makeHelper('h1');
    const h2 = makeHelper('h2');
    const gitCalls: string[][] = [];
    const ctx = makeContext({
      helpers: new Map([
        ['h1', h1],
        ['h2', h2],
      ]),
      gitExec: async (args) => {
        gitCalls.push([...args]);
        if (args.includes('/tmp/wt/h1')) {
          throw new Error('git worktree remove crashed for h1');
        }
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    });
    ctx.earlyReports.set('h2', []);

    await closeAllImpl(ctx);

    expect(h1.upload?.end).toHaveBeenCalledTimes(1);
    expect(h2.upload?.end).toHaveBeenCalledTimes(1);
    expect(h2.state).toBe('stopped');
    expect(h2.worktreeCleaned).toBe(true);
    expect(gitCalls.some((a) => a.includes('/tmp/wt/h2'))).toBe(true);
    expect(ctx.earlyReports.size).toBe(0);
  });
});
