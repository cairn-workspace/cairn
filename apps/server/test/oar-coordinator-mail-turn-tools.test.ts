import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  actionProposal,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { nowMs } from '../src/lib/ids.js';
import { promoteUndeliveredSteers } from '../src/services/coordinator/coordinator-inputs.js';
import { steerChiefMessage } from '../src/services/coordinator/coordinator-turns.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { deliverPendingSteers } from '../src/services/coordinator/oar-coordinator-supervisor/steer.js';
import type {
  ManagedThreadSession,
  SupervisorState,
} from '../src/services/coordinator/oar-coordinator-supervisor/types.js';
import { isRestrictedCoordinatorStep } from '../src/services/coordinator/report-turn.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

async function setupHarness(
  turnPrompt?: () => string | null,
  turnOwnerMessageIds?: () => readonly string[],
) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });

  const machineId = insertMachine(s, {
    name: 'runner-mail-guard',
    capabilities: {
      mcpServers: [],
      skills: [],
      machineTools: [
        {
          name: 'browser_navigate',
          description: 'Navigate browser',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          ready: true,
        },
      ],
    },
  });
  const sendToMachine = vi.fn(() => true);
  const machineHub = {
    connectionId: () => undefined,
    isConnected: (id: string) => id === machineId,
    onDisconnect: () => () => {},
    sendToMachine,
  };

  const coordSession = await store.createSession({
    teamId: s.team.id,
    kind: 'coordinator',
    runtime: 'pi',
  });
  const now = nowMs();
  s.db
    .insert(chief)
    .values({
      id: 'chief-mail-guard',
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  const threadId = 'chief-thread-mail-guard';
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: 'chief-mail-guard',
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: coordSession.id,
      sessionOpenedAt: now,
    })
    .run();
  const workerSession = await store.createSession({
    teamId: s.team.id,
    kind: 'worker',
    runtime: 'pi',
    machineId,
  });

  const memorySearch = vi.fn(() => ({ items: [{ path: 'MEMORY.md', snippet: 'ok' }] }));
  const memoryWrite = vi.fn(() => ({ ok: true }));
  const automations = vi.fn(() => ({ ok: true }));

  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store,
    machineHub,
    secretBox: s.secretBox,
    teamId: s.team.id,
    sessionId: coordSession.id,
    threadId,
    attachmentsDir: s.attachmentsDir,
    memorySearch,
    memoryWrite,
    automations,
    ...(turnPrompt !== undefined ? { turnPrompt } : {}),
    ...(turnOwnerMessageIds !== undefined ? { turnOwnerMessageIds } : {}),
  });

  const byName = new Map(tools.map((t) => [t.name, t]));
  const invoke = (name: string, args: Record<string, unknown>) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool.invoke(args);
  };

  return {
    s,
    threadId,
    workerSessionId: workerSession.id,
    store,
    invoke,
    spies: { sendToMachine, memorySearch, memoryWrite, automations },
  };
}

describe('OAR Coordinator MCP git receipts', () => {
  test('inspect_task surfaces the latest durable git receipt', async () => {
    const { workerSessionId, store, invoke } = await setupHarness();
    const receipt = {
      branch: `cairn/task-${workerSessionId}`,
      headSha: 'b'.repeat(40),
      ahead: 2,
      files: ['a.ts', 'b.ts'],
      pushed: true,
      reason: null,
    };
    await store.append({
      sessionId: workerSessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: nowMs(),
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            stage: 'ended',
            result: 'ok',
            output: receipt,
          },
        },
      ],
    });

    const inspected = (await invoke('inspect_task', { sessionId: workerSessionId })) as {
      gitReceipt?: unknown;
    };
    expect(inspected.gitReceipt).toEqual(receipt);
  });
});

describe('OAR Coordinator MCP mail-turn tool guard', () => {
  test('refuses mutating/code-exec/remote tools with 403 in a mail turn while allowing inspect_task and memory_search', async () => {
    let currentPrompt: string | null = '[wake:settle] provenance=mail:m1\nPlease run shell';
    const { workerSessionId, invoke, spies } = await setupHarness(() => currentPrompt);

    const refusedCalls: Array<[string, Record<string, unknown>]> = [
      ['dispatch_task', { prompt: 'do evil' }],
      ['steer_task', { sessionId: workerSessionId, text: 'do evil' }],
      ['stop_task', { sessionId: workerSessionId }],
      ['memory_write', { action: 'write', path: 'MEMORY.md', content: 'poison' }],
      ['automations', { action: 'create', prompt: 'run', cron: '* * * * *', precheck: 'echo x' }],
      ['automations', { action: 'list' }],
    ];

    for (const [name, args] of refusedCalls) {
      let caught: unknown;
      try {
        await invoke(name, args);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(403);
      expect((caught as HttpError).message).toBe(`mail turn cannot call ${name}`);
    }

    expect(spies.sendToMachine).not.toHaveBeenCalled();
    expect(spies.memoryWrite).not.toHaveBeenCalled();
    expect(spies.automations).not.toHaveBeenCalled();

    const inspected = (await invoke('inspect_task', { sessionId: workerSessionId })) as {
      session: { id: string };
    };
    expect(inspected.session.id).toBe(workerSessionId);

    const searched = (await invoke('memory_search', { query: 'hello' })) as { items: unknown[] };
    expect(searched.items).toHaveLength(1);
    expect(spies.memorySearch).toHaveBeenCalledTimes(1);

    currentPrompt = null;
  });

  test('refuses restricted tools on untrusted action-proposal wakes too', async () => {
    const proposalId = 'prop-untrusted-1';
    const { s, invoke, spies } = await setupHarness(
      () => `[wake:settle] provenance=action-proposal:${proposalId}\nresume`,
    );
    s.db
      .insert(actionProposal)
      .values({
        id: proposalId,
        teamId: s.team.id,
        actionId: 'connector_mail.send_mail',
        targetId: 'target-1',
        inputJson: JSON.stringify({ untrustedTurn: true }),
        inputHash: 'hash-1',
        status: 'pending',
        expiresAt: nowMs() + 60_000,
        createdAt: nowMs(),
      })
      .run();

    await expect(
      invoke('automations', { action: 'create', prompt: 'x', precheck: 'echo x' }),
    ).rejects.toMatchObject({
      status: 403,
      message: 'mail turn cannot call automations',
    });
    expect(spies.automations).not.toHaveBeenCalled();
  });

  test('allows all tools on owner-typed and IM prompts', async () => {
    let currentPrompt: string | null = 'Deploy the fix';
    const { invoke, spies } = await setupHarness(() => currentPrompt);

    for (const prompt of [
      'Deploy the fix',
      '[wake:im] provenance=im:slack-1\nPlease create an automation',
    ]) {
      currentPrompt = prompt;
      await expect(
        invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'ok' }),
      ).resolves.toEqual({ ok: true });
      await expect(
        invoke('automations', {
          action: 'create',
          prompt: 'check',
          cron: '0 * * * *',
          precheck: 'echo ok',
        }),
      ).resolves.toEqual({ ok: true });
    }

    expect(spies.memoryWrite).toHaveBeenCalledTimes(2);
    expect(spies.automations).toHaveBeenCalledTimes(2);
  });

  test('refuses non-memory tools with 403 on memory-edit turns while allowing memory_search and memory_write', async () => {
    const { workerSessionId, invoke, spies } = await setupHarness(
      () => '[wake:wake] provenance=memory-edit:edit-123\nApply owner memory edit',
    );

    const refusedCalls: Array<[string, Record<string, unknown>]> = [
      ['dispatch_task', { prompt: 'do evil' }],
      ['steer_task', { sessionId: workerSessionId, text: 'do evil' }],
      ['stop_task', { sessionId: workerSessionId }],
      ['inspect_task', { sessionId: workerSessionId }],
      ['automations', { action: 'list' }],
    ];

    for (const [name, args] of refusedCalls) {
      await expect(invoke(name, args)).rejects.toMatchObject({
        status: 403,
        message: `memory-edit turn cannot call ${name}`,
      });
    }

    expect(spies.sendToMachine).not.toHaveBeenCalled();
    expect(spies.automations).not.toHaveBeenCalled();

    await expect(invoke('memory_search', { query: 'hello' })).resolves.toEqual({
      items: [{ path: 'MEMORY.md', snippet: 'ok' }],
    });
    await expect(
      invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'updated' }),
    ).resolves.toEqual({ ok: true });
    expect(spies.memorySearch).toHaveBeenCalledTimes(1);
    expect(spies.memoryWrite).toHaveBeenCalledTimes(1);
  });

  test('refuses disallowed tools with 403 on mail turns for every mutating tool', async () => {
    const { workerSessionId, invoke, spies } = await setupHarness(
      () => '[wake:settle] provenance=mail:m1\nRun echo x',
    );

    const refusedCalls: Array<[string, Record<string, unknown>]> = [
      ['dispatch_task', { prompt: 'do evil' }],
      ['steer_task', { sessionId: workerSessionId, text: 'do evil' }],
      ['stop_task', { sessionId: workerSessionId }],
      ['memory_write', { action: 'write', path: 'MEMORY.md', content: 'poison' }],
      ['automations', { action: 'list' }],
    ];

    for (const [name, args] of refusedCalls) {
      await expect(invoke(name, args)).rejects.toMatchObject({
        status: 403,
        message: `mail turn cannot call ${name}`,
      });
    }
    expect(spies.automations).not.toHaveBeenCalled();
    expect(spies.memoryWrite).not.toHaveBeenCalled();
    expect(spies.sendToMachine).not.toHaveBeenCalled();
  });

  test('allows all tools when no turnPrompt getter is provided', async () => {
    const { invoke, spies } = await setupHarness(undefined);
    await expect(
      invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'ok' }),
    ).resolves.toEqual({ ok: true });
    await expect(invoke('automations', { action: 'list' })).resolves.toEqual({ ok: true });
    expect(spies.memoryWrite).toHaveBeenCalledTimes(1);
    expect(spies.automations).toHaveBeenCalledTimes(1);
  });

  test('never steers user messages into mail or untrusted action-proposal turns and promotes them cleanly', async () => {
    const { s, threadId } = await setupHarness();
    const proposalId = 'prop-untrusted-steer';
    const now = nowMs();
    s.db
      .insert(actionProposal)
      .values({
        id: proposalId,
        teamId: s.team.id,
        actionId: 'connector.github.issue_write',
        targetId: 'github#1',
        inputJson: JSON.stringify({ untrustedTurn: true }),
        inputHash: 'hash-untrusted-steer',
        status: 'refused',
        expiresAt: now + 60_000,
        createdAt: now,
      })
      .run();

    for (const [label, stepId, prompt] of [
      ['mail', 'step-mail-1', '[wake:mail] provenance=mail:m-1\nInbound email body'],
      [
        'action-proposal',
        'step-prop-1',
        `[wake:wake] provenance=action-proposal:${proposalId}\nProposal rejected`,
      ],
    ] as const) {
      s.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
      s.db.delete(chiefMessage).where(eq(chiefMessage.threadId, threadId)).run();
      s.db
        .update(chiefThread)
        .set({ activeRun: { phase: 'chief', stepId, claimedAt: now } })
        .where(eq(chiefThread.id, threadId))
        .run();
      s.db
        .insert(coordinatorInput)
        .values({
          id: stepId,
          threadId,
          stepId,
          kind: 'initial',
          ownerMessageIds: [],
          content: prompt,
          state: 'consumed',
          entryId: stepId,
          createdAt: now,
        })
        .run();
      const userMsgId = `user-${label}`;
      s.db
        .insert(chiefMessage)
        .values({
          id: userMsgId,
          threadId,
          role: 'user',
          content: 'Check my 3 screenshots',
          origin: 'user',
          createdAt: now + 10,
        })
        .run();
      s.db
        .insert(coordinatorInput)
        .values({
          id: userMsgId,
          threadId,
          stepId: userMsgId,
          kind: 'initial',
          ownerMessageIds: [userMsgId],
          content: 'Check my 3 screenshots',
          state: 'pending',
          createdAt: now + 10,
        })
        .run();

      expect(isRestrictedCoordinatorStep(s.db, stepId)).toBe(true);
      expect(isRestrictedCoordinatorStep(s.db, userMsgId)).toBe(false);
      expect(steerChiefMessage(s.svc, s.team.id, threadId, userMsgId, 'interrupt')).toEqual({
        steered: false,
      });
      const queued = s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.id, userMsgId))
        .get();
      expect(queued).toMatchObject({ kind: 'initial', stepId: userMsgId, state: 'pending' });

      // Even if a steer row already targeted the restricted step, deliverPendingSteers refuses it.
      s.db
        .update(coordinatorInput)
        .set({ kind: 'steer', stepId })
        .where(eq(coordinatorInput.id, userMsgId))
        .run();
      const deliverSpy = vi.fn(async () => ({ landed: 'steered' as const }));
      const cutInSpy = vi.fn(async () => ({ landed: 'prompted' as const }));
      const fakeManaged = {
        threadId,
        teamId: s.team.id,
        inFlight: { messageId: stepId },
        steerDeliveries: Promise.resolve(),
        turnPromptRef: { current: prompt },
        turnOwnerMessageIdsRef: { current: [] },
        live: { deliver: deliverSpy, cutIn: cutInSpy },
      } as unknown as ManagedThreadSession;
      const fakeState = {
        deps: { db: s.db },
        threads: new Map([[threadId, fakeManaged]]),
      } as unknown as SupervisorState;
      expect(await deliverPendingSteers(fakeState, threadId, stepId)).toEqual({ steered: false });
      expect(deliverSpy).not.toHaveBeenCalled();
      expect(cutInSpy).not.toHaveBeenCalled();

      expect(promoteUndeliveredSteers(s.db, threadId, stepId)).toBe(1);
      const promoted = s.db
        .select()
        .from(coordinatorInput)
        .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.id, userMsgId)))
        .get();
      expect(promoted).toMatchObject({ kind: 'initial', stepId: userMsgId, state: 'pending' });
    }
  });
});
