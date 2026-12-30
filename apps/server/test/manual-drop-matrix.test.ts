import { type Phase, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo as todoTable } from '../src/db/schema.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

async function setup(phase: Phase, hasChanges?: boolean): Promise<{ s: TestServer; id: string }> {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const created = todoRecordSchema.parse(
    await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'p', spec: 'x' })
    ).json(),
  );
  s.db
    .update(todoTable)
    .set({ phase, ...(hasChanges === undefined ? {} : { hasChanges }) })
    .where(eq(todoTable.id, created.id))
    .run();
  return { s, id: created.id };
}

async function patchPhase(s: TestServer, id: string, phase: Phase): Promise<Response> {
  return req(s.app, 'PATCH', `/api/todos/${id}`, { phase });
}

describe('manual drop matrix (#753): done source', () => {
  test('done->todo: never started = 200; changed (already started) = 409 (#1486)', async () => {
    const fresh = await setup('done');
    const res = await patchPhase(fresh.s, fresh.id, 'todo');
    expect(res.status).toBe(200);
    expect(todoRecordSchema.parse(await res.json()).phase).toBe('todo');
    const started = await setup('done', true);
    expect((await patchPhase(started.s, started.id, 'todo')).status).toBe(409);
  });

  test('done->building = 409 (in-progress only takes to-do sources, observed always-plain surface)', async () => {
    const { s, id } = await setup('done', true);
    const res = await patchPhase(s, id, 'building');
    expect(res.status).toBe(409);
    expect(await res.json()).toHaveProperty('error');
  });
});

describe('manual drop matrix (#753): awaiting source', () => {
  test('confirm->done / review->done = 200 (manual acceptance shortcut; merge step not this surface semantics)', async () => {
    for (const phase of ['needs_input'] as const) {
      const { s, id } = await setup(phase);
      const res = await patchPhase(s, id, 'done');
      expect(res.status, phase).toBe(200);
      expect(todoRecordSchema.parse(await res.json()).phase).toBe('done');
    }
  });

  test('confirm/review/failed->closed = 200 (#1247 canceled ending)', async () => {
    for (const phase of ['needs_input', 'failed'] as const) {
      const { s, id } = await setup(phase);
      const res = await patchPhase(s, id, 'closed');
      expect(res.status, phase).toBe(200);
      expect(todoRecordSchema.parse(await res.json()).phase).toBe('closed');
    }
  });

  test('confirm/review->todo = 200 (reference site: unstarted cards can return to to-do)', async () => {
    for (const phase of ['needs_input'] as const) {
      const { s, id } = await setup(phase);
      const res = await patchPhase(s, id, 'todo');
      expect(res.status, phase).toBe(200);
      expect(todoRecordSchema.parse(await res.json()).phase).toBe('todo');
    }
  });

  test('confirm->building goes through the legal funnel edge and is still allowed', async () => {
    const confirm = await setup('needs_input');
    expect((await patchPhase(confirm.s, confirm.id, 'building')).status).toBe(200);
  });

  test('failed→done = 200 without hasChanges (#1247 manual close)', async () => {
    const { s, id } = await setup('failed', false);
    const res = await patchPhase(s, id, 'done');
    expect(res.status).toBe(200);
    expect(todoRecordSchema.parse(await res.json()).phase).toBe('done');
  });
});

describe('manual drop matrix (#753): to-do/in-progress sources and non-landing phases', () => {
  test('todo->building = 200 (#160 manual surface kept: legal edges from the flat-whitelist era do not regress)', async () => {
    const { s, id } = await setup('todo');
    const res = await patchPhase(s, id, 'building');
    expect(res.status).toBe(200);
    expect(todoRecordSchema.parse(await res.json()).phase).toBe('building');
  });

  test('building->done = 200; building->todo = 409 (in-progress is already started, #1486)', async () => {
    const a = await setup('building');
    expect((await patchPhase(a.s, a.id, 'todo')).status).toBe(409);
    const b = await setup('building');
    expect((await patchPhase(b.s, b.id, 'done')).status).toBe(200);
  });

  test('confirm as target = 409 {error} (funnel fallback); done->failed and done->closed = 200', async () => {
    const { s, id } = await setup('done', true);
    const res = await patchPhase(s, id, 'needs_input');
    expect(res.status).toBe(409);
    expect(await res.json()).toHaveProperty('error');
    const retried = await setup('done', true);
    expect((await patchPhase(retried.s, retried.id, 'failed')).status).toBe(200);
    const closed = await setup('done', true);
    expect((await patchPhase(closed.s, closed.id, 'closed')).status).toBe(200);
  });
});
