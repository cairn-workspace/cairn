import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  accountDirFor,
  mapAcpSessionUpdate,
  planContextCompaction,
  planHarnessDegradations,
  type RawEvent,
} from '@cairn/oar-runtime';
import type { MachineAccountEntry } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  machine,
  project,
  session,
  team,
  todo,
} from '../src/db/schema.js';
import {
  appendIncrementalTurnsToBrief,
  composeRoleHandoffBrief,
  decideRoleCompactionRoute,
} from '../src/runtime/conversations/role-compaction.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { applyWorkerShadowHandoff } from '../src/runtime/oar/oar-session-handoff.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    const fn = disposables.pop();
    await fn?.();
  }
});

function makeAccount(
  id: string,
  overrides: Partial<MachineAccountEntry> = {},
): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    weight: 1,
    ...overrides,
  };
}

function createScriptedRuntime(opts: {
  id: 'pi' | 'claude' | 'codex';
  overflowOnFirstPrompt?: boolean;
  contextTokensByTurn?: readonly number[];
  contextWindow?: number;
}) {
  let sessionCount = 0;
  let compactCalls = 0;
  let turnIndex = 0;
  const opened: Array<{
    sessionId: string;
    accountId: string | undefined;
    prompts: string[];
  }> = [];

  const runtime = {
    id: opts.id,
    manualCompaction: { kind: 'supported', activeTurn: 'reject' },
    async installation() {
      return {
        kind: 'available',
        via: 'executable',
        command: `/usr/local/bin/${opts.id}`,
        version: '1.0.0',
      };
    },
    async session(
      _installation: AvailableInstallation,
      sessionOpts: { env?: Record<string, string> },
    ) {
      sessionCount += 1;
      const nativeId = `${opts.id}-native-${sessionCount}`;
      const env = sessionOpts.env;
      const record = {
        sessionId: nativeId,
        accountId: env?.TEST_ACCOUNT_ID ?? env?.CLAUDE_CONFIG_DIR,
        prompts: [] as string[],
      };
      opened.push(record);
      const listeners = new Set<(event: RawEvent) => void>();
      let seq = 0;
      const emit = (events: unknown[]) => {
        seq += 1;
        const frame = {
          kind: 'frame',
          seq,
          receivedAt: Date.now(),
          sessionId: nativeId,
          agentPath: [],
          body: { type: 'assistant', events },
        } as never;
        for (const fn of listeners) fn(frame);
      };

      const liveSession = {
        id: nativeId,
        runtime: opts.id,
        capabilities: {
          steer: true,
          interrupt: true,
          fork: false,
        },
        async compact() {
          compactCalls += 1;
          return { kind: 'completed' };
        },
        async prompt(input: string) {
          record.prompts.push(input);
          const idx = turnIndex;
          turnIndex += 1;
          queueMicrotask(() => {
            if (opts.overflowOnFirstPrompt && idx === 0) {
              emit([
                {
                  kind: 'turn_ended',
                  outcome: {
                    kind: 'failed',
                    failure: 'provider',
                    reason: 'context_length_exceeded',
                  },
                },
              ]);
              return;
            }
            const tokens = opts.contextTokensByTurn?.[idx] ?? 20_000;
            emit([
              { kind: 'tool_call_started', callId: 'seen', tool: 'list_tasks' },
              { kind: 'tool_call_ended', callId: 'seen', result: 'ok' },
              { kind: 'text_delta', text: `reply-${idx}` },
              {
                kind: 'usage',
                usage: {
                  tokens: { input: 1000, output: 200 },
                  context: {
                    tokens,
                    contextWindow: opts.contextWindow ?? 200_000,
                  },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
          return { kind: 'accepted' };
        },
        async deliver() {
          return { landed: 'queued', inputId: `in-${turnIndex}`, result: { kind: 'accepted' } };
        },
        async abort() {
          return { kind: 'accepted' };
        },
        async dispose() {},
        rawEvents(listener: (event: RawEvent) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      return liveSession as never;
    },
  } as never;

  return {
    runtime,
    opened,
    compactCalls: () => compactCalls,
  };
}

describe('issue #8153 unified single-source shadow compaction and cross-account continuity', () => {
  test('planContextCompaction, planHarnessDegradations, and decideRoleCompactionRoute always route via handoff', () => {
    expect(
      planContextCompaction({ kind: 'supported', activeTurn: 'reject' }, { canCompact: true }),
    ).toEqual({ route: 'handoff', reason: 'shadow_compaction' });

    const degradations = planHarnessDegradations({
      runtime: 'claude',
      declaration: {
        manualCompaction: { kind: 'supported', activeTurn: 'reject' },
      },
      session: { canSteer: true, canCompact: true },
      droppedOptions: [],
    });
    const compactionEntry = degradations.find((d) => d.control === 'compaction');
    expect(compactionEntry?.mode).toBe('handoff');

    for (const role of ['coordinator', 'worker'] as const) {
      for (const trigger of ['context_threshold', 'idle_pre_ttl', 'account_switch'] as const) {
        expect(
          decideRoleCompactionRoute({
            role,
            trigger,
            currentExhausted: false,
            nativeCompactAvailable: true,
            manualCompactionSupported: true,
          }),
        ).toBe('handoff');
      }
    }
  });

  test('passive tolerance for external ACP compaction_update remains intact', () => {
    const part = mapAcpSessionUpdate({
      agentId: 'agy',
      runtimeSessionId: 'acp-sess-1',
      update: { sessionUpdate: 'compaction_update', status: 'completed', summary: 'external' },
    });
    expect(part.kind).toBe('lifecycle');
    expect(part.payload).toMatchObject({
      event: 'compaction_update',
      agentId: 'agy',
      runtimeSessionId: 'acp-sess-1',
    });
  });

  test('Coordinator never triggers native session.compact on overflow or idle compaction', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const scripted = createScriptedRuntime({
      id: 'pi',
      overflowOnFirstPrompt: true,
    });
    const store = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams-no-native'),
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      box: s.secretBox,
      store,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams-no-native'),
      attachmentsDir: join(s.dataDir, 'att-no-native'),
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());

    const threadId = 'thread-8153-no-native';
    const now = Date.now();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: 'chief-8153-no-native',
        sessionId: 'sess-8153-no-native',
        sessionOpenedAt: now,
        title: 'Unified compaction test',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const overflowRes = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'continue shipping feature',
      runtime: 'pi',
    });
    expect(overflowRes.status).toBe('completed');
    expect(scripted.compactCalls()).toBe(0);
    expect(scripted.opened.length).toBeGreaterThanOrEqual(2);
    expect(supervisor.harnessReport(threadId)?.compactions).toEqual([
      { route: 'handoff', trigger: 'context_overflow', flush: 'skipped_overflow' },
    ]);

    const idleRecord = await supervisor.compactThread(threadId, 'idle_pre_ttl');
    expect(idleRecord.route).toBe('handoff');
    expect(scripted.compactCalls()).toBe(0);
  });

  test('Coordinator shadow compaction switches to a healthy spare account when current account is stressed >= 90%', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const now = Date.now();

    mkdirSync(accountDirFor(s.dataDir, 'claude', 'acct-a'), { recursive: true });
    mkdirSync(accountDirFor(s.dataDir, 'claude', 'acct-b'), { recursive: true });

    s.db
      .insert(machine)
      .values({
        id: 'local-runner-8153',
        teamId: s.team.id,
        name: 'local-runner',
        kind: 'local',
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-a',
              routingMode: 'balanced',
              accounts: [
                makeAccount('acct-a', {
                  usage: {
                    updatedAt: now - 1000,
                    windows: [
                      {
                        name: '5h',
                        id: '5h',
                        usedPercent: 10,
                        resetsAt: new Date(now + 3_600_000).toISOString(),
                      },
                    ],
                  },
                }),
                makeAccount('acct-b', {
                  usage: {
                    updatedAt: now - 1000,
                    windows: [
                      {
                        name: '5h',
                        id: '5h',
                        usedPercent: 20,
                        resetsAt: new Date(now + 3_600_000).toISOString(),
                      },
                    ],
                  },
                }),
              ],
            },
          },
        },
        createdAt: now,
        updatedAt: now,
      } as typeof machine.$inferInsert)
      .run();

    const scripted = createScriptedRuntime({
      id: 'claude',
      contextTokensByTurn: [20_000, 145_000, 20_000, 20_000],
      contextWindow: 200_000,
    });
    const store = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams-shadow-reroute'),
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      box: s.secretBox,
      store,
      dataDir: s.dataDir,
      homeDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams-shadow-reroute'),
      attachmentsDir: join(s.dataDir, 'att-shadow-reroute'),
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { claude: scripted.runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());

    const threadId = 'thread-8153-shadow-reroute';
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: 'chief-8153-shadow-reroute',
        sessionId: 'sess-8153-shadow-reroute',
        sessionOpenedAt: now,
        title: 'Shadow reroute test',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-8153-1',
        threadId,
        role: 'user',
        content: JSON.stringify('Earlier: ship unified shadow compaction'),
        createdAt: now - 5_000,
      })
      .run();

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'initial turn on acct-a',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });
    expect(scripted.opened[0]?.accountId).toContain('acct-a');

    s.db
      .update(machine)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-a',
              routingMode: 'balanced',
              accounts: [
                makeAccount('acct-a', {
                  usage: {
                    updatedAt: now,
                    windows: [
                      {
                        name: '5h',
                        id: '5h',
                        usedPercent: 95,
                        resetsAt: new Date(now + 3_600_000).toISOString(),
                      },
                    ],
                  },
                }),
                makeAccount('acct-b', {
                  usage: {
                    updatedAt: now,
                    windows: [
                      {
                        name: '5h',
                        id: '5h',
                        usedPercent: 10,
                        resetsAt: new Date(now + 3_600_000).toISOString(),
                      },
                    ],
                  },
                }),
              ],
            },
          },
        },
      })
      .where(eq(machine.id, 'local-runner-8153'))
      .run();

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'heavy turn triggering shadow compaction under stress',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });

    await expect
      .poll(() => supervisor.harnessReport(threadId)?.compactions.length ?? 0, { timeout: 5_000 })
      .toBe(1);

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'follow-up after shadow compaction',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });

    const postSwapSession = scripted.opened.find((entry) =>
      entry.prompts.some((p) => p.includes('follow-up after shadow compaction')),
    );
    expect(postSwapSession?.accountId).toContain('acct-b');
    expect(postSwapSession?.prompts.some((p) => p.includes('[Conversation handoff summary'))).toBe(
      true,
    );
    expect(scripted.compactCalls()).toBe(0);
  });

  test('Worker shadow-compacted brief flows to healthy spare account when current account is rate-limited', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const now = Date.now();

    const sentEvents: unknown[] = [];
    const machineHub = {
      isConnected: () => true,
      sendToMachine: (_machineId: string, event: unknown) => {
        sentEvents.push(event);
        return true;
      },
    };

    s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, s.team.id)).run();

    s.db
      .insert(machine)
      .values({
        id: 'worker-runner-8153',
        teamId: s.team.id,
        name: 'worker-runner',
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-a',
              routingMode: 'balanced',
              accounts: [
                makeAccount('acct-a', { limitedUntil: now + 600_000 }),
                makeAccount('acct-b', {
                  usage: {
                    updatedAt: now - 1000,
                    windows: [
                      {
                        name: '5h',
                        id: '5h',
                        usedPercent: 12,
                        resetsAt: new Date(now + 3_600_000).toISOString(),
                      },
                    ],
                  },
                }),
              ],
            },
          },
        },
        createdAt: now,
        updatedAt: now,
      } as typeof machine.$inferInsert)
      .run();

    const projectId = 'proj-8153';
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'cairn-test',
        repoPath: '/tmp/cairn-test',
        createdAt: now,
        updatedAt: now,
      } as typeof project.$inferInsert)
      .run();

    const sessionId = 'worker-sess-8153';
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        projectId,
        kind: 'worker',
        runtime: 'claude',
        machineId: 'worker-runner-8153',
        status: 'warm_idle',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      } as typeof session.$inferInsert)
      .run();

    s.db
      .insert(todo)
      .values({
        id: 'todo-8153',
        teamId: s.team.id,
        projectId,
        title: 'Ship shadow compaction',
        status: 'in_progress',
        latestBuildId: sessionId,
        seqNum: 1,
        phaseAt: now,
        createdAt: now,
        updatedAt: now,
      } as typeof todo.$inferInsert)
      .run();

    const store = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams-worker-handoff'),
    });
    store.writeSessionMetadata(sessionId, {
      prompt: 'Ship unified shadow compaction',
      accountId: 'acct-a',
      model: 'claude-sonnet-4-6',
    });

    const composed = composeRoleHandoffBrief({
      goal: 'Ship unified shadow compaction',
      rawSummaryText: 'Completed server route updates; pending final verification.',
      fallbackBrief: 'FALLBACK',
      maxChars: 12_000,
    });
    const finalBrief = appendIncrementalTurnsToBrief(
      composed.brief,
      [
        {
          prompt: 'also check cross-account continuity',
          assistantText: 'verified',
          completedAt: now,
        },
      ],
      12_000,
    );

    const applied = await applyWorkerShadowHandoff(
      {
        db: s.db,
        store,
        machineHub,
        secretBox: s.secretBox,
        teamId: s.team.id,
        hub: s.hub,
        user: s.user,
      },
      {
        sessionId,
        baseRunEpoch: 1,
        brief: finalBrief,
        trigger: 'context_threshold',
      },
    );

    expect(applied).toBe(true);
    expect(sentEvents).toHaveLength(1);
    const dispatched = sentEvents[0] as {
      type: string;
      accountId?: string;
      prompt?: string;
      runEpoch?: number;
    };
    expect(dispatched.accountId).toBe('acct-b');
    expect(dispatched.runEpoch).toBe(2);
    expect(dispatched.prompt).toContain('Original task request:');
    expect(dispatched.prompt).toContain('Ship unified shadow compaction');
    expect(dispatched.prompt).toContain('also check cross-account continuity');
    const updatedRow = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(updatedRow?.runEpoch).toBe(2);
  });
});
