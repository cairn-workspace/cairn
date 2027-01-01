import { extractCoordinatorBriefing, ownerWordsOfWorkerPrompt } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleMessageTask } from '../src/runtime/coordinator/oar-coordinator-mcp-task-control.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupHarness() {
  const s = bootServer({ authToken: 'owner-msg-scope-tok' });
  disposables.push(() => s.dispose());
  const runnerId = insertMachine(s, { name: 'runner-msg-scope' });
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(`tok-${runnerId}`) })
    .where(eq(machine.id, runnerId))
    .run();
  const events: Array<Record<string, unknown>> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, runnerId, (e) =>
      events.push(e as Record<string, unknown>),
    ),
  );

  const now = nowMs();
  const chiefDeps = { db: s.db, hub: s.hub, user: s.user };
  const chief = ensureChief(chiefDeps, s.team.id);
  const threadId = coordinatorThreadRow(chiefDeps, chief).id;
  const projectId = 'proj-msg-scope';
  s.db
    .insert(projectTable)
    .values({ id: projectId, teamId: s.team.id, name: 'cairn', repoKind: null, baseBranch: null })
    .run();

  const insertWorkerTask = (id: string, sessionId: string, seqNum: number, title: string) => {
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        projectId,
        machineId: runnerId,
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id,
        teamId: s.team.id,
        projectId,
        seqNum,
        title,
        spec: title,
        phase: 'building',
        phaseAt: now,
        latestBuildId: sessionId,
        createdBy: s.user.id,
        ownerId: s.user.id,
        v: 1,
      })
      .run();
  };
  insertWorkerTask('todo-1', 'sess-1', 1, 'Task One');
  insertWorkerTask('todo-2', 'sess-2', 2, 'Task Two');

  const insertOwnerMessage = (id: string, text: string) => {
    s.db
      .insert(chiefMessage)
      .values({
        id,
        threadId,
        role: 'user',
        content: text,
        origin: 'user',
        sentByAgent: null,
        createdAt: nowMs(),
      })
      .run();
  };

  const makeDeps = (ownerMessageIds: string[], turnId = 'turn-1') => ({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    projectId,
    sessionId: 'coord-sess-msg-scope',
    attachmentsDir: s.attachmentsDir,
    threadId,
    turnOwnerMessageIds: () => ownerMessageIds,
    turnId: () => turnId,
  });

  return {
    s,
    projectId,
    insertOwnerMessage,
    makeDeps,
    workerInputs: () => events.filter((e) => e.type === 'oar.worker.input'),
  };
}

describe('message_task owner message scoping and per-turn exclusivity (#9183)', () => {
  test('exposes scopeQuotes on message_task tool schema', () => {
    const h = setupHarness();
    const msgTool = buildCoordinatorMcpTools(h.makeDeps([])).find((t) => t.name === 'message_task');
    const props = (msgTool?.inputSchema as { properties?: Record<string, unknown> })?.properties;
    expect(props).toHaveProperty('scopeQuotes');
  });

  test('refuses Coordinator note without scopeQuotes during an owner turn', async () => {
    const h = setupHarness();
    const attKey = `${h.s.team.id}/unrelated-att-9183.png`;
    h.insertOwnerMessage(
      'msg-unrelated',
      `Investigate billing chart bug\n![billing.png](attachment:${attKey})`,
    );
    const deps = h.makeDeps(['msg-unrelated'], 'turn-refuse');
    const runtime = createCoordinatorDispatchRuntime(deps);

    await expect(
      handleMessageTask(deps, runtime, {
        taskId: 'todo-1',
        text: 'Owner answered your earlier question.',
      }),
    ).rejects.toThrow(/scopeQuotes/);
    expect(h.workerInputs()).toHaveLength(0);
    expect(
      oarStreamStoreOf(h.s.ctx).readSessionMetadata('sess-1')?.grantedAttachmentIds ?? [],
    ).toEqual([]);
  });

  test('carries only quoted owner words and excludes unrelated text and screenshots when scopeQuotes is given', async () => {
    const h = setupHarness();
    const unrelatedKey = `${h.s.team.id}/unrelated-pic-9183.png`;
    h.insertOwnerMessage(
      'msg-mixed',
      `Keep the back button aligned with the title.\nAlso build a new billing export page.\n![billing.png](attachment:${unrelatedKey})`,
    );
    const deps = h.makeDeps(['msg-mixed'], 'turn-quoted');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const res = await handleMessageTask(deps, runtime, {
      taskId: 'todo-1',
      text: 'Target file is apps/nsh/src/ui/top-bar.tsx',
      scopeQuotes: ['Keep the back button aligned with the title.'],
    });
    expect(res).toMatchObject({ ok: true, forwardedOwnerMessage: 'quoted' });
    const relayed = String(h.workerInputs().at(-1)?.text ?? '');
    expect(ownerWordsOfWorkerPrompt(relayed)).toBe('Keep the back button aligned with the title.');
    expect(relayed).not.toContain('billing export page');
    expect(relayed).not.toContain(unrelatedKey);
    expect(extractCoordinatorBriefing(relayed)).toBe('Target file is apps/nsh/src/ui/top-bar.tsx');
    expect(
      oarStreamStoreOf(h.s.ctx).readSessionMetadata('sess-1')?.grantedAttachmentIds ?? [],
    ).not.toContain('unrelated-pic-9183');
  });

  test('allows Coordinator-only note during an owner turn when ownerMessageIds is []', async () => {
    const h = setupHarness();
    h.insertOwnerMessage('msg-other', 'Start a brand new task for dark mode icons.');
    const deps = h.makeDeps(['msg-other'], 'turn-coord-only');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const res = await handleMessageTask(deps, runtime, {
      taskId: 'todo-1',
      text: 'Reminder: clean up temporary files before finishing.',
      ownerMessageIds: [],
    });
    expect(res).toMatchObject({ ok: true, forwardedOwnerMessage: 'none' });
    const relayed = String(h.workerInputs().at(-1)?.text ?? '');
    expect(relayed).not.toContain('[Forwarded verbatim from the owner]');
    expect(relayed).not.toContain('dark mode icons');
    expect(relayed).toContain('Reminder: clean up temporary files before finishing.');
  });

  test('whole owner message goes to at most one task per turn across message_task and dispatch_task', async () => {
    const h = setupHarness();
    h.insertOwnerMessage('msg-two', '1. Tighten header spacing.\n2. Build a CSV exporter.');

    const deps1 = h.makeDeps(['msg-two'], 'turn-msg-then-dispatch');
    const rt1 = createCoordinatorDispatchRuntime(deps1);
    expect(await handleMessageTask(deps1, rt1, { taskId: 'todo-1' })).toMatchObject({
      ok: true,
      forwardedOwnerMessage: 'whole',
    });
    await expect(
      handleDispatchTask(deps1, rt1, { title: 'CSV exporter', projectId: h.projectId }),
    ).rejects.toThrow(/scopeQuotes/);
    await expect(handleMessageTask(deps1, rt1, { taskId: 'todo-2' })).rejects.toThrow(
      /scopeQuotes/,
    );
    expect(
      await handleDispatchTask(deps1, rt1, {
        title: 'CSV exporter',
        projectId: h.projectId,
        scopeQuotes: ['2. Build a CSV exporter.'],
      }),
    ).toMatchObject({ asyncDispatch: true });

    const deps2 = h.makeDeps(['msg-two'], 'turn-dispatch-then-msg');
    const rt2 = createCoordinatorDispatchRuntime(deps2);
    await handleDispatchTask(deps2, rt2, { title: 'CSV exporter 2', projectId: h.projectId });
    await expect(handleMessageTask(deps2, rt2, { taskId: 'todo-1' })).rejects.toThrow(
      /scopeQuotes/,
    );
    expect(
      await handleMessageTask(deps2, rt2, {
        taskId: 'todo-1',
        scopeQuotes: ['1. Tighten header spacing.'],
      }),
    ).toMatchObject({ ok: true, forwardedOwnerMessage: 'quoted' });
  });

  test('rejects non-verbatim or wake-turn scopeQuotes while allowing plain Coordinator note on wake turns', async () => {
    const h = setupHarness();
    h.insertOwnerMessage('msg-v', 'Update button padding to 12px.');
    const ownerDeps = h.makeDeps(['msg-v'], 'turn-bad-quote');
    const ownerRt = createCoordinatorDispatchRuntime(ownerDeps);
    await expect(
      handleMessageTask(ownerDeps, ownerRt, {
        taskId: 'todo-1',
        scopeQuotes: ['Not in owner message'],
      }),
    ).rejects.toThrow(/verbatim/);

    const wakeDeps = h.makeDeps([], 'turn-wake');
    const wakeRt = createCoordinatorDispatchRuntime(wakeDeps);
    await expect(
      handleMessageTask(wakeDeps, wakeRt, {
        taskId: 'todo-1',
        scopeQuotes: ['Update button padding to 12px.'],
      }),
    ).rejects.toThrow(/scopeQuotes/);
    expect(
      await handleMessageTask(wakeDeps, wakeRt, {
        taskId: 'todo-1',
        text: 'Retry after transient error.',
      }),
    ).toMatchObject({ ok: true, forwardedOwnerMessage: 'none' });
  });
});
