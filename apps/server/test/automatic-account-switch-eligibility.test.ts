import { afterEach, describe, expect, it, vi } from 'vitest';
import { project, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';

const mockWorkerDispatchEnv = vi.fn<() => Record<string, string> | undefined>(() => undefined);

vi.mock('../src/services/oar/oar-worker-dispatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/oar/oar-worker-dispatch.js')>();
  return {
    ...actual,
    workerDispatchEnv: () => mockWorkerDispatchEnv(),
  };
});

import {
  evaluateSessionAccountSwitchEligibility,
  sessionProjectId,
  withOarSessionAccount,
} from '../src/accounts/providers/automatic-account-switch-eligibility.js';
import { bootServer } from './helpers.js';

afterEach(() => {
  mockWorkerDispatchEnv.mockReset();
  mockWorkerDispatchEnv.mockReturnValue(undefined);
});

describe('automatic-account-switch-eligibility', () => {
  it('attaches account metadata to OAR session rows when runtime has a vendor and accountId', () => {
    const store = {
      readSessionMetadata: (id: string) =>
        id === 's1' ? { accountId: 'acct-1' } : id === 's2' ? { accountId: '   ' } : null,
    } as never;

    expect(withOarSessionAccount(store, { id: 's1', runtime: 'claude' })).toEqual({
      id: 's1',
      runtime: 'claude',
      account: { vendor: 'claude', accountId: 'acct-1' },
    });
    expect(withOarSessionAccount(store, { id: 's2', runtime: 'claude' })).toEqual({
      id: 's2',
      runtime: 'claude',
    });
    expect(withOarSessionAccount(store, { id: 's3', runtime: 'claude' })).toEqual({
      id: 's3',
      runtime: 'claude',
    });
  });

  it('resolves sessionProjectId from metadata first and falls back to linked todo', async () => {
    const s = await bootServer();
    try {
      const now = nowMs();
      s.ctx.db
        .insert(project)
        .values({
          id: 'proj-linked',
          teamId: s.team.id,
          name: 'Linked Project',
        })
        .run();
      s.ctx.db
        .insert(todo)
        .values({
          id: 'todo-linked',
          teamId: s.team.id,
          projectId: 'proj-linked',
          title: 'Linked Task',
          latestBuildId: 'sess-linked',
          phaseAt: now,
          seqNum: 1,
        })
        .run();

      expect(
        sessionProjectId(s.ctx, { id: 'sess-linked', teamId: s.team.id }, {
          projectId: 'proj-meta',
        } as never),
      ).toBe('proj-meta');
      expect(
        sessionProjectId(s.ctx, { id: 'sess-linked', teamId: s.team.id }, {
          projectId: null,
        } as never),
      ).toBeNull();
      expect(sessionProjectId(s.ctx, { id: 'sess-linked', teamId: s.team.id }, null)).toBe(
        'proj-linked',
      );
      expect(sessionProjectId(s.ctx, { id: 'sess-missing', teamId: s.team.id }, null)).toBeNull();
    } finally {
      s.dispose();
    }
  });

  it('evaluates switch eligibility across env keys, plans, pinned dirs, harness resume, and prompt progress', async () => {
    const s = await bootServer();
    try {
      const baseRow = {
        id: 'sess-1',
        teamId: s.team.id,
        runtime: 'claude',
        runtimeSessionId: null,
      } as never;
      const baseCaps = {
        accounts: {
          claude: {
            accounts: [
              { id: 'acct-sub', plan: 'pro' },
              { id: 'acct-api', plan: 'api_key' },
            ],
          },
        },
        harnesses: [{ runtime: 'claude', operations: { resume: 'supported' } }],
      } as never;

      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [{ kind: 'assistant', payload: { text: 'Working' } }] as never,
        }),
      ).toEqual({ ok: true });

      mockWorkerDispatchEnv.mockReturnValue({ ANTHROPIC_API_KEY: 'sk-ant-123' });
      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [],
        }),
      ).toEqual({ ok: false, reason: 'non-subscription' });

      mockWorkerDispatchEnv.mockReturnValue({ ANTHROPIC_API_KEY: '   ' });
      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [],
        }),
      ).toEqual({ ok: true });

      mockWorkerDispatchEnv.mockReturnValue(undefined);
      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-api',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [],
        }),
      ).toEqual({ ok: false, reason: 'non-subscription' });

      mockWorkerDispatchEnv.mockReturnValue({ CLAUDE_CONFIG_DIR: '/custom/claude' });
      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [],
        }),
      ).toEqual({ ok: false, reason: 'history-cannot-move' });

      mockWorkerDispatchEnv.mockReturnValue({ CLAUDE_CONFIG_DIR: '   ' });
      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [],
        }),
      ).toEqual({ ok: true });

      mockWorkerDispatchEnv.mockReturnValue(undefined);
      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: {
            accounts: { claude: { accounts: [{ id: 'acct-sub', plan: 'pro' }] } },
            harnesses: [{ runtime: 'claude', operations: { resume: 'unsupported' } }],
          } as never,
          meta: { projectId: null, prompt: 'Fix the bug' } as never,
          records: [],
        }),
      ).toEqual({ ok: false, reason: 'history-cannot-move' });

      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: baseRow,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null, prompt: '   ' } as never,
          records: [{ kind: 'tool', payload: { name: 'read' } }] as never,
        }),
      ).toEqual({ ok: false, reason: 'history-cannot-move' });

      expect(
        evaluateSessionAccountSwitchEligibility(s.ctx, {
          row: {
            id: 'sess-1',
            teamId: s.team.id,
            runtime: 'claude',
            runtimeSessionId: 'rt-123',
          } as never,
          vendor: 'claude',
          fromAccountId: 'acct-sub',
          capabilities: baseCaps,
          meta: { projectId: null } as never,
          records: [{ kind: 'assistant', payload: { text: 'Done step 1' } }] as never,
        }),
      ).toEqual({ ok: true });
    } finally {
      s.dispose();
    }
  });
});
