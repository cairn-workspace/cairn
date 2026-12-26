import type { Phase } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { session as sessionTable, todo as todoTable } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { getTaskThreadRecap } from '../src/services/tasks/task-recap.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER = 'owner-token-7268';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };

async function seedTaskWithOarChunks(
  s: ReturnType<typeof bootServer>,
  opts: {
    title: string;
    phase: Phase;
    sessionStatus: 'warm_idle' | 'active' | 'disposed';
    chunks: Array<{ kind: 'user' | 'assistant'; text: string }>;
  },
): Promise<string> {
  const machineId = insertMachine(s, { name: `m-${opts.title}`, kind: 'local' });
  const projRes = await s.app.request('/api/projects', {
    method: 'POST',
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `proj-${opts.title}` }),
  });
  const proj = (await projRes.json()) as { id: string };
  const todoRes = await s.app.request(`/api/projects/${proj.id}/todos`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ title: opts.title, spec: opts.title }),
  });
  const created = (await todoRes.json()) as { id: string };
  const store = oarStreamStoreOf(s.ctx);
  const sess = await store.createSession({
    teamId: s.ctx.team.id,
    kind: 'worker',
    runtime: 'claude',
    runtimeSessionId: `rt-${created.id}`,
    machineId,
  });
  const now = Date.now();
  s.ctx.db
    .update(sessionTable)
    .set({ status: opts.sessionStatus, updatedAt: now })
    .where(eq(sessionTable.id, sess.id))
    .run();
  s.ctx.db
    .update(todoTable)
    .set({ phase: opts.phase, phaseAt: now, latestBuildId: sess.id })
    .where(eq(todoTable.id, created.id))
    .run();

  await store.append({
    sessionId: sess.id,
    runEpoch: 1,
    records: opts.chunks.map((c, idx) => ({
      oarSeq: idx,
      at: now - (opts.chunks.length - idx) * 1000,
      kind: c.kind,
      payload: { text: c.text },
    })),
  });
  return created.id;
}

describe('task-recap i18n and streamed chunk assembly (#7268)', () => {
  test('renders pure Chinese recap and joins streamed assistant chunks instead of stray trailing character', async () => {
    const s = bootServer({ authToken: OWNER });
    const todoId = await seedTaskWithOarChunks(s, {
      title: '记账小应用',
      phase: 'done',
      sessionStatus: 'warm_idle',
      chunks: [
        { kind: 'user', text: '帮我做一个记账小应用' },
        { kind: 'assistant', text: '记账小应用已完成并运行在本地端口 ' },
        { kind: 'assistant', text: '8080 ' },
        { kind: 'assistant', text: '上' },
      ],
    });

    const recap = getTaskThreadRecap(
      { db: s.ctx.db, store: oarStreamStoreOf(s.ctx) },
      s.ctx.team.id,
      todoId,
    );

    expect(recap.summary).not.toContain('Work completed');
    expect(recap.summary).not.toContain('Next:');
    expect(recap.summary).not.toContain('— 上');
    expect(recap.summary).toContain('记账小应用');
    expect(recap.summary).toContain('记账小应用已完成并运行在本地端口 8080 上');
    expect(recap.nextStep).toContain('下一步');
  });

  test('splits Chinese sentences on 。 without requiring trailing whitespace and preserves English tasks', async () => {
    const s = bootServer({ authToken: OWNER });
    const zhId = await seedTaskWithOarChunks(s, {
      title: '报表导出',
      phase: 'done',
      sessionStatus: 'warm_idle',
      chunks: [
        { kind: 'user', text: '加上导出功能' },
        { kind: 'assistant', text: '已完成报表导出功能。并补充了全部单元测试。' },
      ],
    });
    const zhRecap = getTaskThreadRecap(
      { db: s.ctx.db, store: oarStreamStoreOf(s.ctx) },
      s.ctx.team.id,
      zhId,
    );
    expect(zhRecap.state).toContain('已完成报表导出功能');
    expect(zhRecap.state).not.toContain('并补充了全部单元测试');

    const enId = await seedTaskWithOarChunks(s, {
      title: 'Budget app',
      phase: 'done',
      sessionStatus: 'warm_idle',
      chunks: [
        { kind: 'user', text: 'Build a budget app' },
        { kind: 'assistant', text: 'Built the budget app and verified all routes.' },
      ],
    });
    const enRecap = getTaskThreadRecap(
      { db: s.ctx.db, store: oarStreamStoreOf(s.ctx) },
      s.ctx.team.id,
      enId,
    );
    expect(enRecap.summary).toContain('Work completed and the worker is idle');
    expect(enRecap.nextStep).toBe('Next: verify results or archive.');
  });
});
