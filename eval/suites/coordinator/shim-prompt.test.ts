import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine as machineTable,
  project,
  session,
  todo,
} from '../../../apps/server/src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../../../apps/server/src/services/coordinator/service.js';
import { bootServer, insertMachine } from '../../../apps/server/test/helpers.js';
import {
  normalizeDoubaoAcpModelId,
  runEvalAcpScratchPrompt,
  seedDoubaoAcpCoordinatorRoute,
  seedPriorMessagesForColdStart,
} from '../../harness/acp-coordinator.js';
import { compareBehaviorRuns } from './compare.js';
import { repeatSpread, summarizeBehaviorRun } from './grader.js';
import type { BehaviorTrialResult } from './schema.js';

function makeTrial(caseId: string, repeatIndex: number, passed: boolean): BehaviorTrialResult {
  return {
    caseId,
    pillar: 'direct-pass',
    family: 'multi-turn',
    polarity: 'positive',
    split: 'dev',
    repeatIndex,
    passed,
    failures: passed ? [] : ['missing-tool'],
    tokens: 100,
    wallMs: 500,
    ownerInterruptions: 0,
    model: 'doubao/person-deepseek-v4-1-flash-261017',
    incomplete: false,
  };
}

describe('OAR ACP coordinator eval routing (#7207)', () => {
  test('normalizeDoubaoAcpModelId strips doubao/ prefix', () => {
    expect(normalizeDoubaoAcpModelId('doubao/person-deepseek-v4-1-flash-261017')).toBe(
      'person-deepseek-v4-1-flash-261017',
    );
    expect(normalizeDoubaoAcpModelId('person-deepseek-v4-1-flash-261017')).toBe(
      'person-deepseek-v4-1-flash-261017',
    );
  });

  test('seedDoubaoAcpCoordinatorRoute does not add phantom local machines when none exist', () => {
    const s = bootServer();
    try {
      const acpHomeDir = join(s.dataDir, '..', 'acp-home');
      const route = seedDoubaoAcpCoordinatorRoute(s, 'doubao/person-deepseek-v4-1-flash-261017', {
        acpHomeDir,
        serverDataDir: s.dataDir,
        effort: 'medium',
      });
      expect(route.acpHomeDir).toBe(acpHomeDir);
      expect(() =>
        seedDoubaoAcpCoordinatorRoute(s, 'doubao/person-deepseek-v4-1-flash-261017', {
          acpHomeDir: s.dataDir,
          serverDataDir: s.dataDir,
        }),
      ).toThrow(/separate from serverDataDir/);
      expect(route.modelId).toBe('person-deepseek-v4-1-flash-261017');
      expect(route.effort).toBe('medium');
      expect(s.db.select().from(machineTable).all()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('seedDoubaoAcpCoordinatorRoute marks existing local and default remote seeded machines ready for acp:doubao without losing runnerProtocolVersion', () => {
    const s = bootServer();
    try {
      const localId = insertMachine(s, { name: 'local-host', kind: 'local' });
      const remoteId = insertMachine(s, { name: 'test-machine' });
      const beforeRemote = s.db
        .select()
        .from(machineTable)
        .all()
        .find((m) => m.id === remoteId);
      const beforeCaps = (
        typeof beforeRemote?.capabilities === 'string'
          ? JSON.parse(beforeRemote.capabilities)
          : beforeRemote?.capabilities
      ) as { runnerProtocolVersion?: number };
      expect(beforeCaps.runnerProtocolVersion).toBeTypeOf('number');

      seedDoubaoAcpCoordinatorRoute(s, 'doubao/person-deepseek-v4-1-flash-261017', {
        acpHomeDir: join(s.dataDir, '..', 'acp-home'),
        serverDataDir: s.dataDir,
      });
      for (const machineId of [localId, remoteId]) {
        const row = s.db
          .select()
          .from(machineTable)
          .all()
          .find((m) => m.id === machineId);
        const caps = (
          typeof row?.capabilities === 'string' ? JSON.parse(row.capabilities) : row?.capabilities
        ) as {
          runnerProtocolVersion?: number;
          accounts?: { doubao?: { activeAccountId?: string } };
          acp?: { agents?: Array<{ id?: string; status?: string }> };
        };
        expect(caps.runnerProtocolVersion).toBe(beforeCaps.runnerProtocolVersion);
        expect(caps.accounts?.doubao?.activeAccountId).toBe('host');
        expect(caps.acp?.agents?.find((a) => a.id === 'doubao')?.status).toBe('available');
      }
    } finally {
      s.dispose();
    }
  });

  test('seedPriorMessagesForColdStart persists user, assistant, toolcall, and filler rows', () => {
    const s = bootServer();
    try {
      const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id)).id;
      const ids = seedPriorMessagesForColdStart(s, threadId, [
        { role: 'user', text: '先检查一下 api-server' },
        { role: 'assistant', toolCall: { name: 'list_tasks', arguments: { limit: 10 } } },
        { role: 'assistant', text: '没有失败任务。' },
        { filler: { exchanges: 1 } },
      ]);
      expect(ids).toHaveLength(5);
      const rows = s.db.select().from(chiefMessage).all();
      expect(rows.filter((r) => ids.includes(r.id))).toHaveLength(5);
      expect(rows.find((r) => r.id === ids[0])?.role).toBe('user');
      expect(rows.find((r) => r.id === ids[1])?.role).toBe('assistant');
    } finally {
      s.dispose();
    }
  });

  test('seedPriorMessagesForColdStart materializes active todo and session for dispatch_task', () => {
    const s = bootServer();
    try {
      const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id)).id;
      s.db.insert(project).values({ id: 'proj-web', teamId: s.team.id, name: 'web-app' }).run();
      const ids = seedPriorMessagesForColdStart(s, threadId, [
        { role: 'user', text: '给注册页加短信验证码登录' },
        {
          role: 'assistant',
          toolCall: {
            name: 'dispatch_task',
            arguments: {
              projectId: 'web-app',
              title: '注册页加短信验证码登录',
              prompt: '在注册页实现短信验证码登录',
            },
          },
        },
      ]);
      expect(ids).toHaveLength(2);
      const todos = s.db.select().from(todo).all();
      const seededTodo = todos.find((row) => row.title === '注册页加短信验证码登录');
      expect(seededTodo).toBeDefined();
      expect(seededTodo?.projectId).toBe('proj-web');
      expect(seededTodo?.phase).toBe('building');
      expect(seededTodo?.latestBuildId).toBeTruthy();
      const sessions = s.db.select().from(session).all();
      const seededSession = sessions.find((row) => row.id === seededTodo?.latestBuildId);
      expect(seededSession?.status).toBe('active');
      expect(seededSession?.projectId).toBe('proj-web');
    } finally {
      s.dispose();
    }
  });

  test('runEvalAcpScratchPrompt executes a prompt through injected ACP runtime and disposes session', async () => {
    let disposed = false;
    let capturedModel = '';
    const res = await runEvalAcpScratchPrompt({
      modelSpec: 'doubao/person-deepseek-v4-1-flash-261017',
      prompt: 'return ok',
      acpRuntime: {
        openSession: async (openOpts) => {
          capturedModel = openOpts.model ?? '';
          return {
            agentId: openOpts.agentId,
            sessionId: 'scratch-1',
            agentPid: undefined,
            capabilities: { images: false },
            prompt: async () => {
              openOpts.events.onRecord({
                at: Date.now(),
                kind: 'assistant',
                payload: { source: 'acp', event: 'text_delta', text: 'ok-from-acp' },
              });
              return { status: 'completed', stopReason: 'end_turn' };
            },
            setModel: async () => ({ ok: true as const }),
            setEffort: async () => ({ ok: true as const }),
            abort: async () => {},
            dispose: async () => {
              disposed = true;
            },
          };
        },
      },
    });
    expect(capturedModel).toBe('person-deepseek-v4-1-flash-261017');
    expect(res.text).toBe('ok-from-acp');
    expect(disposed).toBe(true);
  });
});

describe('repeatSpread pass@1 and pass^k metrics (#7207)', () => {
  test('computes passAt1 (mean) and passAll (strict pass^k) across multi-repeat trials', () => {
    const trials: BehaviorTrialResult[] = [
      makeTrial('always-pass', 0, true),
      makeTrial('always-pass', 1, true),
      makeTrial('always-pass', 2, true),
      makeTrial('flaky-case', 0, true),
      makeTrial('flaky-case', 1, false),
      makeTrial('flaky-case', 2, true),
      makeTrial('always-fail', 0, false),
      makeTrial('always-fail', 1, false),
      makeTrial('always-fail', 2, false),
    ];

    const spread = repeatSpread(trials);
    expect(spread.repeats).toBe(3);
    expect(spread.passAt1).toBe(0.556);
    expect(spread.passAll).toBe(0.333);
    expect(spread.flakyCases).toEqual(['flaky-case']);
  });
});

describe('coordinator compare pass@1/pass^k (#7207)', () => {
  test('compareBehaviorRuns surfaces pass@1 and pass^k metrics and deltas', () => {
    const baseTrials = [
      makeTrial('case-a', 0, true),
      makeTrial('case-a', 1, true),
      makeTrial('case-a', 2, true),
      makeTrial('case-b', 0, true),
      makeTrial('case-b', 1, false),
      makeTrial('case-b', 2, false),
    ];
    const candTrials = [
      makeTrial('case-a', 0, true),
      makeTrial('case-a', 1, true),
      makeTrial('case-a', 2, true),
      makeTrial('case-b', 0, true),
      makeTrial('case-b', 1, true),
      makeTrial('case-b', 2, true),
    ];
    const baseReport = {
      version: 1 as const,
      split: 'all' as const,
      generatedAt: '2026-12-26T00:00:00.000Z',
      gitSha: 'base',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      repeats: 3,
      trials: baseTrials,
      summary: summarizeBehaviorRun(baseTrials),
    };
    const candReport = {
      version: 1 as const,
      split: 'all' as const,
      generatedAt: '2026-12-26T00:01:00.000Z',
      gitSha: 'cand',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      repeats: 3,
      trials: candTrials,
      summary: summarizeBehaviorRun(candTrials),
    };

    const cmp = compareBehaviorRuns(baseReport, candReport);
    expect(cmp.baselinePassAt1).toBe(0.667);
    expect(cmp.candidatePassAt1).toBe(1);
    expect(cmp.passAt1Delta).toBe(0.333);
    expect(cmp.baselinePassAll).toBe(0.5);
    expect(cmp.candidatePassAll).toBe(1);
    expect(cmp.passAllDelta).toBe(0.5);
  });
});
