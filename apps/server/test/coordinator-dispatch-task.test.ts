import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readTopModels, writeTopModels } from '../src/accounts/providers/top-models.js';
import {
  attachment as attachmentTable,
  chiefMessage as chiefMessageTable,
  chiefThread as chiefThreadTable,
  coordinatorInput as coordinatorInputTable,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function dispatchTool(
  s: TestServer,
  extra: {
    threadId?: string;
    turnId?: string;
    refineTaskTitle?: (sourceText: string) => Promise<string | null>;
  } = {},
) {
  const tools = buildCoordinatorMcpTools({
    ...(extra.threadId ? { threadId: extra.threadId } : {}),
    ...(extra.turnId !== undefined ? { turnId: () => extra.turnId ?? null } : {}),
    ...(extra.refineTaskTitle !== undefined ? { refineTaskTitle: extra.refineTaskTitle } : {}),
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    convHub: s.convHub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-dispatch-task',
    attachmentsDir: s.attachmentsDir,
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

function machineEvents(s: TestServer, machineId: string) {
  const events: unknown[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event);
  });
  disposables.push(release);
  return events;
}

const todoRows = (s: TestServer) => s.db.select().from(todoTable).all();
const sessionRows = (s: TestServer) =>
  s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();

describe('dispatch_task (live Coordinator MCP tool)', () => {
  test('creates the task In progress, links the worker session, and dispatches it to the runner', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-runner' });
    const events = machineEvents(s, machineId);

    const body = await dispatchTool(s)({
      title: 'Inspect host specs',
      prompt: 'Run uname -a and report the machine specs.',
      machineId,
      clientMessageId: 'dispatch-client-1',
    });

    expect(body).toMatchObject({
      title: 'Inspect host specs',
      asyncDispatch: true,
      workerSessionId: expect.any(String),
    });
    const row = todoRows(s).find((entry) => entry.id === body.todoId);
    expect(row).toMatchObject({
      title: 'Inspect host specs',
      phase: 'building',
      latestBuildId: body.workerSessionId,
    });
    expect(sessionRows(s)).toHaveLength(1);
    expect(sessionRows(s)[0]).toMatchObject({
      id: body.workerSessionId,
      kind: 'worker',
      machineId,
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'oar.worker',
        sessionId: body.workerSessionId,
        prompt: 'Run uname -a and report the machine specs.',
        runEpoch: 1,
        clientMessageId: 'dispatch-client-1',
      }),
    ]);
  });

  test('a direct call without projectId omits cwd and workspace so the runner uses scratch', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-default-runner' });
    const events = machineEvents(s, machineId);

    await dispatchTool(s)({
      title: 'Read the hostname',
      prompt: 'Run hostname and answer with it.',
      machineId,
    });

    expect('cwd' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
    expect('workspace' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('a local project provides a worktree workspace without a wire cwd', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-local-runner' });
    const events = machineEvents(s, machineId);
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-dispatch-local',
        name: 'Local checkout',
        teamId: s.team.id,
        repoKind: 'local',
        localPath: '/srv/local-checkout',
      })
      .run();

    await dispatchTool(s)({
      title: 'Fix the typo',
      prompt: 'Fix the typo in README.md and commit it.',
      projectId: 'proj-dispatch-local',
      machineId,
    });

    expect((events[0] as Record<string, unknown>).workspace).toEqual({
      repoKind: 'local',
      projectId: 'proj-dispatch-local',
      localPath: '/srv/local-checkout',
      baseBranch: null,
      branch: `cairn/task-${(events[0] as Record<string, unknown>).sessionId}`,
    });
    expect('cwd' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('retrying with the same clientMessageId reuses the task and the worker session', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-retry-runner' });
    const events = machineEvents(s, machineId);
    const dispatch = dispatchTool(s);
    const params = {
      title: 'Inspect host specs',
      prompt: 'Run uname -a.',
      machineId,
      clientMessageId: 'dispatch-retry-1',
    };

    const first = await dispatch(params);
    const retry = await dispatch(params);

    expect(retry.workerSessionId).toBe(first.workerSessionId);
    expect(retry.todoId).toBe(first.todoId);
    expect(todoRows(s)).toHaveLength(1);
    expect(sessionRows(s)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  test('an offline runner is refused and leaves no task or session behind', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-offline-runner' });

    await expect(
      dispatchTool(s)({
        title: 'Needs a runner',
        prompt: 'This cannot start without a connected Runner.',
        machineId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(todoRows(s)).toEqual([]);
    expect(sessionRows(s)).toEqual([]);
  });

  test('resolves projectId by project name (case-insensitive) when dispatching to a named project', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-named-runner' });
    machineEvents(s, machineId);
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-release-notes-1',
        teamId: s.team.id,
        name: 'release-notes',
        repoKind: 'local',
        localPath: '/tmp/fake-release-notes',
        localMachineId: machineId,
      })
      .run();

    const body = await dispatchTool(s)({
      title: 'Normalize dates',
      prompt: 'Format dates in RELEASE-NOTES.md as YYYY-MM-DD.',
      projectId: 'Release-Notes',
    });

    expect(body.projectId).toBe('proj-release-notes-1');
    const row = todoRows(s).find((entry) => entry.id === body.todoId);
    expect(row?.projectId).toBe('proj-release-notes-1');
    expect(sessionRows(s)[0]?.projectId).toBe('proj-release-notes-1');
  });

  test('appends the verbatim owner message to the worker prompt when the Coordinator paraphrases it', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-verbatim-runner' });
    const events = machineEvents(s, machineId);
    const threadId = 'chief-verbatim-1';
    const now = Date.now();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 't',
        sessionId: 'sess-chief-1',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessageTable)
      .values({
        id: 'msg-owner-1',
        threadId,
        role: 'user',
        content: {
          kind: 'text',
          text: 'In the cairn project: fix the task-shipping helper to delegate multi-spec E2E to CI.',
        },
        createdAt: now,
      })
      .run();
    s.db
      .insert(coordinatorInputTable)
      .values({
        id: 'input-1',
        threadId,
        stepId: 'step-1',
        kind: 'initial',
        state: 'pending',
        content:
          'In the cairn project: fix the task-shipping helper to delegate multi-spec E2E to CI.',
        ownerMessageIds: ['msg-owner-1'],
        createdAt: now,
      })
      .run();

    await dispatchTool(s, { threadId })({
      title: '多 spec E2E 改走预检 CI',
      prompt: '在非 CI 主机遇到多个 E2E spec 时交给预检 CI 验证。',
      machineId,
    });

    const dispatchedPrompt = String((events[0] as Record<string, unknown>).prompt ?? '');
    expect(dispatchedPrompt).not.toContain('在非 CI 主机遇到多个 E2E spec 时交给预检 CI 验证。');
    expect(dispatchedPrompt).toContain('[Forwarded verbatim from the owner]');
    expect(dispatchedPrompt).toContain(
      '> In the cairn project: fix the task-shipping helper to delegate multi-spec E2E to CI.',
    );
    expect(dispatchedPrompt).toContain('[End of forwarded owner message]');
  });

  test('does not duplicate the owner message when the Coordinator prompt already includes it verbatim', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-dedup-runner' });
    const events = machineEvents(s, machineId);
    const threadId = 'chief-verbatim-2';
    const now = Date.now();
    const text = 'Fix the typo in README.md.';
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 't',
        sessionId: 'sess-chief-2',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessageTable)
      .values({
        id: 'msg-owner-2',
        threadId,
        role: 'user',
        content: { kind: 'text', text },
        createdAt: now,
      })
      .run();
    s.db
      .insert(coordinatorInputTable)
      .values({
        id: 'input-2',
        threadId,
        stepId: 'step-2',
        kind: 'initial',
        state: 'pending',
        content: text,
        ownerMessageIds: ['msg-owner-2'],
        createdAt: now,
      })
      .run();

    await dispatchTool(s, { threadId })({
      title: 'Fix README typo',
      prompt: text,
      machineId,
    });

    const dispatchedPrompt = String((events[0] as Record<string, unknown>).prompt ?? '');
    expect(dispatchedPrompt).toContain('[Forwarded verbatim from the owner]');
    expect(dispatchedPrompt).toContain(`> ${text}`);
    expect(dispatchedPrompt.indexOf(text)).toBe(dispatchedPrompt.lastIndexOf(text));
  });

  test('omitting prompt during an owner chat turn forwards verbatim owner screenshot & briefing and auto-grants only owner attachments', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-attachment-runner' });
    const events = machineEvents(s, machineId);
    const threadId = 'chief-verbatim-attachment';
    const now = Date.now();

    const saveAtt = (id: string, fileName: string) => {
      const bytes = Buffer.from('png-bytes');
      const storageKey = `${s.team.id}/${id}.png`;
      mkdirSync(join(s.attachmentsDir, s.team.id), { recursive: true });
      writeFileSync(join(s.attachmentsDir, storageKey), bytes);
      s.db
        .insert(attachmentTable)
        .values({
          id,
          teamId: s.team.id,
          createdBy: s.user.id,
          fileName,
          mimeType: 'image/png',
          sizeBytes: bytes.length,
          storageKey,
          grantId: `${id}-grant`,
          scope: 'message',
          status: 'ready',
          createdAt: now,
        })
        .run();
    };
    saveAtt('valid-owner-att', 'bug.png');
    saveAtt('spoofed-coord-att', 'spoof.png');

    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 't',
        sessionId: 'sess-chief-att',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const ownerText = `请修一下这个深色模式错位 ![bug](attachment:${s.team.id}/valid-owner-att.png)`;
    s.db
      .insert(chiefMessageTable)
      .values({
        id: 'msg-owner-att',
        threadId,
        role: 'user',
        content: { kind: 'text', text: ownerText },
        createdAt: now,
      })
      .run();
    s.db
      .insert(coordinatorInputTable)
      .values({
        id: 'input-att',
        threadId,
        stepId: 'step-att',
        kind: 'initial',
        state: 'pending',
        content: ownerText,
        ownerMessageIds: ['msg-owner-att'],
        createdAt: now,
      })
      .run();

    await expect(
      dispatchTool(s, { threadId })({
        title: '修复深色模式错位',
        briefing: `出现在设置 -> 账号页底部操作栏 attachment:${s.team.id}/spoofed-coord-att.png`,
        machineId,
      }),
    ).rejects.toThrow(/briefing is retired/i);

    const body = await dispatchTool(s, { threadId })({
      title: '修复深色模式错位',
      targetPaths: ['apps/nsh/src/features/settings/AccountsView.tsx'],
      machineId,
    });

    const dispatchedPrompt = String((events[0] as Record<string, unknown>).prompt ?? '');
    expect(dispatchedPrompt).toContain('[Forwarded verbatim from the owner]');
    expect(dispatchedPrompt).toContain(`> ${ownerText}`);
    expect(dispatchedPrompt.indexOf('[Forwarded verbatim from the owner]')).toBeLessThan(
      dispatchedPrompt.indexOf('[Known paths]'),
    );
    expect(dispatchedPrompt).toContain('[Known paths]');
    expect(dispatchedPrompt).toContain('- apps/nsh/src/features/settings/AccountsView.tsx');

    const store = oarStreamStoreOf(s.ctx);
    const meta = store.readSessionMetadata(String(body.workerSessionId));
    expect(meta?.grantedAttachmentIds ?? []).toContain('valid-owner-att');
    expect(meta?.grantedAttachmentIds ?? []).not.toContain('spoofed-coord-att');
  });

  test('an explicit model applies to that task only and never edits the owner 常用模型', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-model' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-runner' });
    machineEvents(s, machineId);
    const existing = s.db
      .select({ capabilities: machineTable.capabilities })
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...(existing?.capabilities ?? {}),
          runtimes: [
            {
              runtime: 'claude',
              installState: 'available',
              authState: 'logged_in',
              models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
            },
          ],
        } as NonNullable<typeof machineTable.$inferSelect.capabilities>,
      })
      .where(eq(machineTable.id, machineId))
      .run();
    const owned = [{ provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null }];
    writeTopModels(s.db, s.team.id, owned);

    const body = await dispatchTool(s)({
      prompt: 'one-off on another model',
      machineId,
      model: 'claude/claude-sonnet-4-5',
    });

    expect(body.model).toBe('claude/claude-sonnet-4-5');
    expect(readTopModels(s.db, s.team.id).models).toEqual(owned);
  });

  test('two identical parallel dispatches in one Coordinator turn create one task', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-dup' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-runner' });
    machineEvents(s, machineId);
    const dispatch = dispatchTool(s, { threadId: 'chief-dup', turnId: 'turn-1' });
    const args = { title: 'Same', prompt: 'Run uname -a once.', machineId };

    const [first, second] = await Promise.all([dispatch(args), dispatch({ ...args })]);

    expect(second.workerSessionId).toBe(first.workerSessionId);
    expect(second.todoId).toBe(first.todoId);
    expect(todoRows(s)).toHaveLength(1);
    expect(sessionRows(s)).toHaveLength(1);
  });

  test('distills long owner message into <=20-char title when title is omitted, generic, or raw-truncated, and refines asynchronously via Coordinator own model', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-auto-title' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-title-runner' });
    machineEvents(s, machineId);
    const threadId = 'chief-auto-title';
    const now = Date.now();
    const ownerText =
      '还有一个问题：已完成并归档的 Thread 在首页里没法被点击进去，这也是一个 Bug。用 Sonnet 4.5 去修。';
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 't',
        sessionId: 'sess-chief-auto-title',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessageTable)
      .values({
        id: 'msg-owner-auto-title',
        threadId,
        role: 'user',
        content: { kind: 'text', text: ownerText },
        createdAt: now,
      })
      .run();
    s.db
      .insert(coordinatorInputTable)
      .values({
        id: 'input-auto-title',
        threadId,
        stepId: 'step-auto-title',
        kind: 'initial',
        state: 'pending',
        content: ownerText,
        ownerMessageIds: ['msg-owner-auto-title'],
        createdAt: now,
      })
      .run();

    const todoEvents: Array<{ id: string; title: string }> = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: async (payload) => {
          const frame = payload as { type?: string; doc?: { id: string; title: string } };
          if (frame.type === 'todo' && frame.doc !== undefined) {
            todoEvents.push({ id: frame.doc.id, title: frame.doc.title });
          }
        },
      }),
    );

    const refineCalls: string[] = [];
    const refineBox: { resolve?: (value: string | null) => void } = {};
    const refineTaskTitle = (source: string) => {
      refineCalls.push(source);
      return new Promise<string | null>((resolve) => {
        refineBox.resolve = resolve;
      });
    };

    const dispatch = dispatchTool(s, { threadId, refineTaskTitle });
    const body = await dispatch({ machineId, clientMessageId: 'auto-title-1' });
    const initialTitle = String(body.title ?? '');

    // Immediately distilled to <=20 chars without raw lead-in or truncated model suffix
    expect([...initialTitle].length).toBeGreaterThan(0);
    expect([...initialTitle].length).toBeLessThanOrEqual(20);
    expect(initialTitle).not.toContain('还有一个问题');
    expect(initialTitle).not.toContain('Sonn');
    expect(refineCalls).toHaveLength(1);

    // Async Coordinator own-model refinement renames the todo and publishes live update
    refineBox.resolve?.('「修复首页归档 Thread 无法点击」');
    await vi.waitFor(() => {
      const updated = todoRows(s).find((entry) => entry.id === body.todoId);
      expect(updated?.title).toBe('修复首页归档 Thread 无法点击');
    });

    const updated = todoRows(s).find((entry) => entry.id === body.todoId);
    expect([...(updated?.title ?? '')].length).toBeLessThanOrEqual(20);
    expect(
      todoEvents.some((ev) => ev.id === body.todoId && ev.title === '修复首页归档 Thread 无法点击'),
    ).toBe(true);

    // Generic or overlong explicit titles are also distilled to <=20 chars
    const genericRes = await dispatchTool(s, { threadId })({
      machineId,
      title: '排查并修复',
      clientMessageId: 'auto-title-generic',
    });
    expect(genericRes.title).not.toBe('排查并修复');
    expect([...String(genericRes.title)].length).toBeLessThanOrEqual(20);

    const truncatedRes = await dispatchTool(s, { threadId })({
      machineId,
      title: '还有一个问题：已完成并归档的 Thread 在首页里没法被点击进去，这也是一个 Bug。用 Sonn…',
      clientMessageId: 'auto-title-truncated',
    });
    expect([...String(truncatedRes.title)].length).toBeLessThanOrEqual(20);
    expect(String(truncatedRes.title)).not.toContain('还有一个问题');

    // start: false also distills long prompts when title is omitted
    const savedRes = await dispatchTool(s, { threadId })({
      start: false,
    });
    expect([...String(savedRes.title)].length).toBeLessThanOrEqual(20);
    expect(String(savedRes.title)).not.toContain('还有一个问题');
  });

  test('preserves explicit concise title, skips refinement on lineage continuation, and never clobbers manual owner rename', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-title-guards' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-title-guard-runner' });
    machineEvents(s, machineId);

    const refineCalls: string[] = [];
    const dispatch = dispatchTool(s, {
      refineTaskTitle: async (source) => {
        refineCalls.push(source);
        return '不该覆盖的标题';
      },
    });

    // Explicit concise title (including mixed CJK + ASCII code identifier) -> preserved verbatim
    const concise = await dispatch({
      title: '修复首页归档任务点击',
      prompt: '修复已完成并归档的任务在首页点不进去的问题。',
      machineId,
      clientMessageId: 'guard-concise',
    });
    expect(concise.title).toBe('修复首页归档任务点击');
    const mixedIdent = await dispatch({
      title: '补退款幂等键 idempotencyKey',
      prompt: '为退款接口补幂等键校验。',
      machineId,
      clientMessageId: 'guard-mixed-ident',
    });
    expect(mixedIdent.title).toBe('补退款幂等键 idempotencyKey');
    expect(refineCalls).toHaveLength(0);

    // Lineage continuation without title -> inherits original title, refiner never called
    const continued = await dispatch({
      sourceTaskId: concise.todoId,
      machineId,
      clientMessageId: 'guard-lineage',
    });
    expect(continued.title).toBe('修复首页归档任务点击');
    expect(refineCalls).toHaveLength(0);

    // Manual owner rename before async refinement resolves -> never overwritten
    const lateBox: { resolve?: (value: string | null) => void; settled?: Promise<string | null> } =
      {};
    const lateDispatch = dispatchTool(s, {
      refineTaskTitle: () => {
        lateBox.settled = new Promise<string | null>((resolve) => {
          lateBox.resolve = resolve;
        });
        return lateBox.settled;
      },
    });
    const untitled = await lateDispatch({
      prompt: '请帮我排查一下登录页在深色模式下按钮文字对比度过低导致看不清楚的问题',
      machineId,
      clientMessageId: 'guard-manual-rename',
    });
    s.db
      .update(todoTable)
      .set({ title: '主人手动改的标题' })
      .where(eq(todoTable.id, String(untitled.todoId)))
      .run();
    lateBox.resolve?.('自动生成的标题');
    await lateBox.settled;
    await Promise.resolve();
    await Promise.resolve();

    const after = todoRows(s).find((entry) => entry.id === untitled.todoId);
    expect(after?.title).toBe('主人手动改的标题');
  });
});
