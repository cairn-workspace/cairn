import { join } from 'node:path';
import type { RawEvent, Runtime } from '@cairn/oar-runtime';
import { formatGitReceiptLine, type GitReceipt, type TaskShip } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  chiefThread,
  coordinatorInput,
  message as messageTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { attachOarWorkerFile } from '../src/services/conversations/agent-attachments.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { settleWakePrompt } from '../src/services/coordinator/prompts.js';
import { renderWakeState, wakeStateToken } from '../src/services/coordinator/wake-state.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import {
  classifyDeliverableCategory,
  evaluateWorkerArtifactCheck,
  formatWorkerArtifactCheckLines,
  WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../src/services/oar/worker-artifact-check.js';
import { completedWakePrompt } from '../src/services/oar/worker-todo-sync-prompts.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { bootServer, seedResearchProject } from './helpers.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const THREAD_ID = 'chief-artifact-check-thread';
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

function seedThread(s: ReturnType<typeof bootServer>, threadId = THREAD_ID) {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function makeFakeEchoRuntime(capturedPrompts: string[]): Runtime {
  const basePiRuntime = createCoordinatorRuntimeRegistry().get('pi');
  return {
    ...basePiRuntime,
    async installation() {
      return { kind: 'available', via: 'bundled' } as const;
    },
    async session() {
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const emit = (record: RawEvent) => {
        for (const observer of observers) observer(record);
      };
      const queryIdle = () => ({
        value: { kind: 'idle' as const },
        freshness: 'live' as const,
        seq: nextSeq,
      });
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq: nextSeq });
      const accepted = (seq: number) => ({
        kind: 'accepted' as const,
        inputId: `in-${seq}`,
        seq,
        requestId: `req-${seq}`,
        request: {
          kind: 'request' as const,
          id: `req-${seq}`,
          seq,
          receivedAt: Date.now(),
          sessionId: 'fake-coord-artifact-check',
          agentPath: [],
          direction: 'toRuntime' as const,
          body: { kind: 'native' as const, type: 'control', native: {} },
        },
        response: {
          kind: 'response' as const,
          requestId: `req-${seq}`,
          seq,
          receivedAt: Date.now(),
          sessionId: 'fake-coord-artifact-check',
          agentPath: [],
          body: { kind: 'answered' as const, native: {} },
        },
      });
      return {
        id: 'fake-coord-artifact-check',
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: false,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        events() {
          return () => {};
        },
        async prompt(input: string) {
          capturedPrompts.push(input);
          emit({
            kind: 'frame',
            seq: nextSeq++,
            receivedAt: Date.now(),
            sessionId: 'fake-coord-artifact-check',
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                { kind: 'text_delta', text: 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
          return accepted(nextSeq);
        },
        async queue() {
          return accepted(nextSeq);
        },
        async abort() {
          return accepted(nextSeq);
        },
        async deliver() {
          return { landed: 'steered' as const, inputId: 'deliv', result: accepted(nextSeq) };
        },
        async steerOrQueue() {
          return { landed: 'queued' as const, result: accepted(nextSeq) };
        },
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq: nextSeq,
        }),
        contextUsage: queryNull,
        status: queryIdle,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose() {},
      };
    },
  };
}

describe('worker artifact self-check', () => {
  test('classifies deliverable categories accurately', () => {
    expect(classifyDeliverableCategory('desktop-1440-light.png', 'image/png')).toBe('screenshot');
    expect(classifyDeliverableCategory('mobile-390-dark.png', 'image/png')).toBe('screenshot');
    expect(classifyDeliverableCategory('architecture-diagram.png', 'image/png')).toBe('diagram');
    expect(classifyDeliverableCategory('dir-tree.svg', 'image/svg+xml')).toBe('diagram');
    expect(classifyDeliverableCategory('deps.mmd', 'text/plain')).toBe('diagram');
    expect(classifyDeliverableCategory('directory-tree.md', 'text/markdown')).toBe('document');
    expect(classifyDeliverableCategory('prototype.html', 'text/html')).toBe('html');
    expect(classifyDeliverableCategory('report.pptx', 'application/octet-stream')).toBe('slides');
    expect(classifyDeliverableCategory('finance.xlsx', 'application/octet-stream')).toBe(
      'spreadsheet',
    );
    expect(classifyDeliverableCategory('photo.png', 'image/png')).toBe('image');
  });

  test('flags directory reorganization task that delivers UI screenshots and apologizes', () => {
    const result = evaluateWorkerArtifactCheck({
      title: '目录重组方案 C 第 2～4 批',
      spec: '按方案重组目录并输出目录树与结构图，不改界面。',
      workerReply: '抱歉，刚才误附了桌面和手机截图，现补上目录树文本。',
      gitFiles: ['docs/structure.md', 'scripts/reorg.mjs'],
      deliverables: [
        { id: 'a1', fileName: 'desktop-light.png', mimeType: 'image/png' },
        { id: 'a2', fileName: 'desktop-dark.png', mimeType: 'image/png' },
        { id: 'a3', fileName: 'mobile-light.png', mimeType: 'image/png' },
        { id: 'a4', fileName: 'mobile-dark.png', mimeType: 'image/png' },
      ],
    });

    expect(result.status).toBe('warn');
    expect(result.findings.some((f) => f.includes('reorganising folders'))).toBe(true);
    expect(result.findings.some((f) => f.includes('4 UI screenshot(s)'))).toBe(true);
    expect(result.findings.some((f) => f.includes('says a file was wrong'))).toBe(true);

    const lines = formatWorkerArtifactCheckLines(result).join('\n');
    expect(lines).toContain(`${WORKER_ARTIFACT_CHECK_HEADER} status=warn`);
    expect(lines).toContain('desktop-light.png (UI screenshot)');
    expect(lines).toContain('tell the user in plain words');
  });

  test('catches non-UI tasks with screenshots, explicit format mismatches, and missing screenshots without false positives', () => {
    expect(
      evaluateWorkerArtifactCheck({
        title: '设置页弹窗布局改版',
        gitFiles: ['apps/web/src/SettingsModal.tsx'],
        deliverables: [
          { fileName: 'desktop-1440.png', mimeType: 'image/png' },
          { fileName: 'mobile-390.png', mimeType: 'image/png' },
        ],
        workerReply: '已完成布局改版，附桌面和手机截图。',
      }).status,
    ).toBe('ok');

    expect(
      evaluateWorkerArtifactCheck({
        title: '目录重组方案 C',
        deliverables: [
          { fileName: 'directory-tree.md', mimeType: 'text/markdown' },
          { fileName: 'architecture-diagram.png', mimeType: 'image/png' },
        ],
        workerReply: '已完成重组并附上目录树文档与结构图。',
      }).status,
    ).toBe('ok');

    expect(
      evaluateWorkerArtifactCheck({
        title: '修复订单并发锁',
        deliverables: [],
        gitFiles: ['apps/server/src/orders.ts'],
        workerReply: '抱歉刚才超时了，现在测试已全部通过。',
      }).status,
    ).toBe('ok');

    expect(
      evaluateWorkerArtifactCheck({
        title: '重构日志轮转',
        deliverables: [
          { fileName: 'desktop-light.png', mimeType: 'image/png' },
          { fileName: 'mobile-light.png', mimeType: 'image/png' },
        ],
        gitFiles: ['apps/server/src/logger.ts'],
        workerReply: '已完成日志轮转重构。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '目录整理（不要改动界面，无需截图）',
        deliverables: [{ fileName: 'desktop-preview.png', mimeType: 'image/png' }],
        workerReply: '已完成整理。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '编写迁移说明文档',
        deliverables: [{ fileName: 'desktop-1440.png', mimeType: 'image/png' }],
        workerReply: '已完成迁移文档。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '目录重组方案 C',
        deliverables: [{ fileName: 'shot-1.png', mimeType: 'image/png' }],
        workerReply: '已完成。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '制作汇报幻灯片 PPT',
        deliverables: [{ fileName: 'preview.png', mimeType: 'image/png' }],
        workerReply: '已完成。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '导出财务表格 Excel',
        deliverables: [{ fileName: 'preview.png', mimeType: 'image/png' }],
        workerReply: '已完成。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '登录页交互原型 HTML',
        deliverables: [{ fileName: 'shot.png', mimeType: 'image/png' }],
        workerReply: '已完成。',
      }).status,
    ).toBe('warn');

    expect(
      evaluateWorkerArtifactCheck({
        title: '截取登录页桌面和手机截图',
        deliverables: [],
        workerReply: '已完成。',
      }).status,
    ).toBe('warn');
  });

  test('syncOarWorkerTodoStatus emits the self-check before truncated output and retains prior wrong attachments on turn 2', async () => {
    const s = bootServer({ authToken: 'owner-token-artifact-check' });
    disposables.push(() => s.dispose());
    seedThread(s);
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.homeDir, 'streams') });
    const project = seedResearchProject(s.db, s.team.id);
    const now = nowMs();

    const workerSession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
    });
    const todoId = `todo-artifact-${newRecordId()}`;
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: project.id,
        title: '目录重组方案 C 第 2～4 批',
        spec: '按方案 C 重组目录并输出目录树和结构图',
        phase: 'building',
        phaseAt: now,
        seqNum: 42,
        latestBuildId: workerSession.id,
      })
      .run();

    for (const fileName of [
      'desktop-light.png',
      'desktop-dark.png',
      'mobile-light.png',
      'mobile-dark.png',
    ]) {
      attachOarWorkerFile(
        { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub },
        {
          sessionId: workerSession.id,
          requestId: `req-${fileName}`,
          todoId,
          fileName,
          contentBase64: TINY_PNG_BASE64,
        },
      );
    }

    const receipt: GitReceipt = {
      branch: 'cairn/task-reorg',
      headSha: 'abc1234',
      ahead: 1,
      files: ['docs/structure.md', 'scripts/reorg.mjs'],
      pushed: false,
      reason: null,
    };

    const longText = `抱歉，刚才误附了桌面和手机截图，现补上目录树。\n${'a'.repeat(13_000)}\nTAIL`;
    await store.append({
      sessionId: workerSession.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now + 1,
          kind: 'tool',
          payload: { phase: 'end', text: formatGitReceiptLine(receipt), gitReceipt: receipt },
        },
        { oarSeq: 1, at: now + 2, kind: 'assistant', payload: { text: longText } },
      ],
    });

    await syncOarWorkerTodoStatus(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user, store, wakeCoalesceMs: 0 },
      { id: workerSession.id, teamId: s.team.id, kind: 'worker', parentChiefThreadId: THREAD_ID },
      'completed',
    );

    const turn1Raw = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, THREAD_ID))
      .all()
      .at(-1)?.content;
    expect(turn1Raw).toBeDefined();
    const turn1Rendered = renderWakeState(s.db, turn1Raw ?? '');

    const debugIdx = turn1Rendered.indexOf(`${WORKER_ARTIFACT_CHECK_HEADER} status=warn`);
    const replyIdx = turn1Rendered.indexOf('final reply (data');
    expect(debugIdx).toBeGreaterThan(-1);
    expect(replyIdx).toBeGreaterThan(debugIdx);
    expect(turn1Rendered).toContain('desktop-light.png (UI screenshot)');
    expect(turn1Rendered).toContain('4 UI screenshot(s)');
    expect(turn1Rendered).toContain('Use steer_task if the right file is still missing');

    s.db
      .update(sessionTable)
      .set({ runEpoch: 2 })
      .where(eq(sessionTable.id, workerSession.id))
      .run();
    await store.append({
      sessionId: workerSession.id,
      runEpoch: 2,
      records: [
        { oarSeq: 0, at: now + 10, kind: 'user', payload: { text: '目录树在哪里？' } },
        {
          oarSeq: 1,
          at: now + 11,
          kind: 'assistant',
          payload: { text: '不好意思，之前的截图发错了，下面是文字版目录树。' },
        },
      ],
    });
    s.db.update(todoTable).set({ phase: 'building' }).where(eq(todoTable.id, todoId)).run();
    s.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, THREAD_ID)).run();

    await syncOarWorkerTodoStatus(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user, store, wakeCoalesceMs: 0 },
      {
        id: workerSession.id,
        teamId: s.team.id,
        kind: 'worker',
        runEpoch: 2,
        parentChiefThreadId: THREAD_ID,
      },
      'completed',
      { fromStatus: 'active' },
    );

    const turn2Raw = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, THREAD_ID))
      .all()
      .at(-1)?.content;
    const turn2Rendered = renderWakeState(s.db, turn2Raw ?? '');
    expect(turn2Rendered).toContain(`${WORKER_ARTIFACT_CHECK_HEADER} status=warn`);
    expect(turn2Rendered).toContain('attached in an earlier turn');
    expect(turn2Rendered).toContain('4 UI screenshot(s)');
    expect(turn2Rendered).toContain('截图发错了');
  });

  test('settleWakePrompt and wake-state closingInstruction flag mismatched deliverables even when landed', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = nowMs();
    s.db.insert(projectTable).values({ id: 'p-art', teamId: s.team.id, name: 'cairn' }).run();
    const landed: TaskShip = {
      state: 'shipped',
      target: 'main',
      headSha: '5ffd14fd86d5e16fe79164e13db9b277bac72c80',
      at: now,
    };
    s.db
      .insert(sessionTable)
      .values({
        id: 'sess-art-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'completed',
        epochCursors: {},
        ship: landed,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-art-1',
        teamId: s.team.id,
        projectId: 'p-art',
        title: '目录重组方案 C',
        spec: '输出目录树与结构图',
        phase: 'done',
        phaseAt: now,
        seqNum: 7,
        latestBuildId: 'sess-art-1',
        hasChanges: true,
      })
      .run();
    s.db
      .insert(attachmentTable)
      .values({
        id: 'att-art-1',
        todoId: 'todo-art-1',
        teamId: s.team.id,
        createdBy: 'oar-session:sess-art-1',
        fileName: 'mobile-dark.png',
        mimeType: 'image/png',
        sizeBytes: 123,
        storageKey: 'key-art-1',
        grantId: 'g-1',
        scope: 'deliverable',
        status: 'ready',
        createdAt: now,
      })
      .run();
    s.db
      .insert(messageTable)
      .values({
        id: 'msg-art-1',
        conversationId: 'sess-art-1',
        role: 'assistant',
        content: '抱歉，我误附了手机截图，目录树在下方。',
        createdAt: now,
      })
      .run();

    const record = getTodo({ db: s.db }, 'todo-art-1');
    if (record === null) throw new Error('todo missing');
    const renderedSettle = renderWakeState(s.db, settleWakePrompt(s.db, record));
    expect(renderedSettle).toContain(`${WORKER_ARTIFACT_CHECK_HEADER} status=warn`);
    expect(renderedSettle).toContain('mobile-dark.png (UI screenshot)');

    const renderedClosing = renderWakeState(
      s.db,
      wakeStateToken('closing', 'todo-art-1', { sessionId: 'sess-art-1' }),
    );
    expect(renderedClosing).toContain('[artifact check] above found a wrong or mismatched file');
    expect(renderedClosing).toContain('Use steer_task if the right file is still missing');
  });

  test('formatTurnPrompt appends fallback self-check reminder only when missing from worker_completion', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedThread(s, 'thread-fallback-check');
    const streamsDir = join(s.homeDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const capturedPrompts: string[] = [];
    const registry = createCoordinatorRuntimeRegistry({
      overrides: { pi: makeFakeEchoRuntime(capturedPrompts) },
    });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-fallback-check',
      kind: 'worker_completion',
      prompt: 'Worker finished build without receipt',
    });
    expect(capturedPrompts.at(-1)).toContain(WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER);

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId: 'thread-fallback-check',
      kind: 'worker_completion',
      prompt: `${WORKER_ARTIFACT_CHECK_HEADER} status=ok (no files)\nWorker finished`,
    });
    expect(capturedPrompts.at(-1)).not.toContain('status=check_required');
    expect(capturedPrompts.at(-1)).toContain(
      `${WORKER_ARTIFACT_CHECK_HEADER} status=ok (no files)`,
    );
  });

  test('redacts secrets and strips brackets/newlines in artifact names and reply snippets', () => {
    const result = evaluateWorkerArtifactCheck({
      title: '目录重组',
      deliverables: [{ fileName: 'desktop[1]\nfake.png', mimeType: 'image/png' }],
      workerReply: '抱歉误附了截图 sk-ant-api03-1234567890abcdefghijklmnop',
    });
    const text = formatWorkerArtifactCheckLines(result).join('\n');
    expect(text).not.toContain('sk-ant-api03-1234567890abcdefghijklmnop');
    expect(text).not.toContain('desktop[1]\nfake.png');
  });

  test('warns when apps/nsh UI files change with zero visual media, text-only HTML, or skipped-verification excuses', () => {
    const noMedia = evaluateWorkerArtifactCheck({
      title: 'Fix sidebar spacing',
      gitFiles: ['apps/nsh/src/components/Sidebar.tsx'],
      deliverables: [],
      hasChanges: true,
    });
    expect(noMedia.status).toBe('warn');
    expect(noMedia.findings.join('\n')).toContain('macmini-nsh-verify.mjs');

    const textOnlyHtml = evaluateWorkerArtifactCheck({
      title: 'Fix sidebar spacing',
      gitFiles: ['apps/nsh/src/components/Sidebar.tsx'],
      deliverables: [{ fileName: 'report.html', mimeType: 'text/html', hasVisualMedia: false }],
      hasChanges: true,
    });
    expect(textOnlyHtml.status).toBe('warn');

    const htmlWithMedia = evaluateWorkerArtifactCheck({
      title: 'Fix sidebar spacing',
      gitFiles: ['apps/nsh/src/components/Sidebar.tsx'],
      deliverables: [{ fileName: 'report.html', mimeType: 'text/html', hasVisualMedia: true }],
      hasChanges: true,
    });
    expect(htmlWithMedia.status).toBe('ok');

    const skippedExcuse = evaluateWorkerArtifactCheck({
      title: 'Fix sidebar spacing',
      gitFiles: ['apps/nsh/src/components/Sidebar.tsx'],
      deliverables: [{ fileName: 'after-desktop.png', mimeType: 'image/png' }],
      workerReply:
        'Due to developer workstation isolation, I skipped running Mac mini nsh test verification.',
      hasChanges: true,
    });
    expect(skippedExcuse.status).toBe('warn');
    expect(skippedExcuse.findings.join('\n')).toContain('macmini-nsh-verify.mjs');

    const s = bootServer();
    disposables.push(s.dispose);
    const todoRow = {
      id: 'todo-nsh-warn',
      teamId: s.team.id,
      projectId: null,
      seqNum: 99,
      title: 'Fix sidebar spacing',
      spec: 'Fix sidebar spacing',
      phase: 'waiting_merge' as const,
      phaseAt: nowMs(),
      createdAt: nowMs(),
      updatedAt: nowMs(),
      hasChanges: true,
    };
    s.db.insert(todoTable).values(todoRow).run();
    const wakeBody = completedWakePrompt(
      todoRow as never,
      'Updated sidebar.',
      [],
      [],
      'sess-nsh-warn',
      {
        branch: 'feat/sidebar',
        headSha: 'abc123',
        ahead: 1,
        files: ['apps/nsh/src/components/Sidebar.tsx'],
      } as never,
    );
    expect(wakeBody).toContain(`${WORKER_ARTIFACT_CHECK_HEADER} status=warn`);
    const rendered = renderWakeState(s.db, wakeBody);
    expect(rendered).toContain(
      `The ${WORKER_ARTIFACT_CHECK_HEADER} above found a wrong or mismatched file.`,
    );
  });
});
