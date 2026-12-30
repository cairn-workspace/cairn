import { CHIEF_DIGEST_THREAD_ID_PREFIX } from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { actionJournal, chiefMessage, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

const rowsOf = (threadId: string) =>
  H.s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();

const sentRows = (content: string) =>
  H.s.db
    .select()
    .from(chiefMessage)
    .all()
    .filter((row) => row.role === 'user' && row.content === content);

async function openChannel(): Promise<{ id: string; projectId: string }> {
  const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/channels/${H.projectId}`);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; projectId: string };
}

describe('a project message from the composer never falls back to the main thread', () => {
  test('the composer route uses the existing project channel instead of tagging a main-thread message', async () => {
    const channel = await openChannel();
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'check the export',
      clientMessageId: 'retarget-mainless-1',
      projectId: H.projectId,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      thread: { id: string; projectId?: string | null };
      message: { id: string };
    };
    expect(body.thread.id).toBe(channel.id);
    expect(rowsOf(H.threadId)).toEqual([]);
    expect(sentRows('check the export').map((row) => [row.threadId, row.projectId])).toEqual([
      [channel.id, H.projectId],
    ]);
  });

  test('a project with no channel keeps the existing main-thread tag', async () => {
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'tag only',
      clientMessageId: 'retarget-tag-1',
      projectId: H.projectId,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { thread: { id: string } };
    expect(body.thread.id).toBe(H.threadId);
    expect(sentRows('tag only').map((row) => [row.threadId, row.projectId])).toEqual([
      [H.threadId, H.projectId],
    ]);
    expect(
      H.s.db.select().from(chiefThread).where(eq(chiefThread.projectId, H.projectId)).all(),
    ).toHaveLength(0);
  });

  test('the main-thread conversation route redirects a project message to that channel', async () => {
    await openChannel();
    const res = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
      content: 'tag the export',
      clientMessageId: 'retarget-mainless-2',
      projectId: H.projectId,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { thread: { id: string; projectId?: string | null } };
    expect(body.thread.projectId).toBe(H.projectId);
    expect(body.thread.id).not.toBe(H.threadId);
    expect(rowsOf(H.threadId)).toEqual([]);
    expect(sentRows('tag the export').map((row) => row.threadId)).toEqual([body.thread.id]);
  });

  test('an archived project refuses the composer message and writes nothing to main', async () => {
    expect((await req(H.s.app, 'POST', `/api/projects/${H.projectId}/archive`)).status).toBe(200);
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'late message',
      clientMessageId: 'retarget-mainless-3',
      projectId: H.projectId,
    });
    expect(res.status).toBe(409);
    expect(rowsOf(H.threadId)).toEqual([]);
    expect(sentRows('late message')).toEqual([]);
  });

  test('a body threadId cannot override the project channel', async () => {
    const channel = await openChannel();
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      threadId: H.threadId,
      content: 'project first',
      clientMessageId: 'retarget-mainless-5',
      projectId: H.projectId,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { thread: { id: string; projectId?: string | null } };
    expect(body.thread.id).toBe(channel.id);
    expect(rowsOf(H.threadId)).toEqual([]);
  });

  test('a composer message for a missing project answers 404 and writes nothing to main', async () => {
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'nowhere',
      clientMessageId: 'retarget-mainless-4',
      projectId: 'missing-project',
    });
    expect(res.status).toBe(404);
    expect(rowsOf(H.threadId)).toEqual([]);
    expect(sentRows('nowhere')).toEqual([]);
  });

  test('a redirected main-thread message is published on the channel it landed in', async () => {
    const publisher = () => {
      const events: object[] = [];
      return {
        events,
        subscriber: {
          nextSeq: () => 1,
          send: async (event: object) => {
            events.push(event);
          },
        },
      };
    };
    const main = publisher();
    const channel = await openChannel();
    const intoChannel = publisher();
    const offMain = H.s.convHub.subscribe(H.threadId, main.subscriber);
    const offChannel = H.s.convHub.subscribe(channel.id, intoChannel.subscriber);
    try {
      const res = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
        content: 'route me',
        clientMessageId: 'retarget-publish-1',
        projectId: H.projectId,
      });
      expect(res.status).toBe(201);
    } finally {
      offMain();
      offChannel();
    }
    expect(main.events).toEqual([]);
    expect(intoChannel.events.some((event) => (event as { type: string }).type === 'message')).toBe(
      true,
    );
  });

  test('a send revives an archived channel thread instead of starting a second history', async () => {
    const channel = await openChannel();
    H.s.db
      .update(chiefThread)
      .set({ archivedAt: nowMs(), activeRun: null })
      .where(eq(chiefThread.id, channel.id))
      .run();
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'continue here',
      clientMessageId: 'retarget-revive-1',
      projectId: H.projectId,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { thread: { id: string; archived?: boolean } };
    expect(body.thread.id).toBe(channel.id);
    expect(
      H.s.db.select().from(chiefThread).where(eq(chiefThread.id, channel.id)).get()?.archivedAt,
    ).toBeNull();
    expect(
      H.s.db.select().from(chiefThread).where(eq(chiefThread.projectId, H.projectId)).all(),
    ).toHaveLength(1);
  });
});

describe('a single thread read resolves an archived channel', () => {
  test('returns the archived channel with its project, while the list still omits it', async () => {
    const channel = await openChannel();
    H.s.db
      .update(chiefThread)
      .set({ archivedAt: nowMs(), activeRun: null })
      .where(eq(chiefThread.id, channel.id))
      .run();
    const listed = (await (
      await req(H.s.app, 'GET', `/api/teams/${H.teamId}/chief/threads`)
    ).json()) as { id: string }[];
    expect(listed.map((row) => row.id)).not.toContain(channel.id);
    const res = await req(H.s.app, 'GET', `/api/teams/${H.teamId}/chief/threads/${channel.id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: channel.id,
      projectId: H.projectId,
      archived: true,
    });
  });

  test('keeps the main thread readable and refuses another team and side threads', async () => {
    const channel = await openChannel();
    expect(
      (await req(H.s.app, 'GET', `/api/teams/${H.teamId}/chief/threads/${H.threadId}`)).status,
    ).toBe(200);
    expect(
      (await req(H.s.app, 'GET', `/api/teams/other-team/chief/threads/${channel.id}`)).status,
    ).toBe(404);
    expect(
      (
        await req(
          H.s.app,
          'GET',
          `/api/teams/${H.teamId}/chief/threads/${CHIEF_DIGEST_THREAD_ID_PREFIX}${H.chiefId}`,
        )
      ).status,
    ).toBe(404);
  });
});

describe('project archive changes reach the open page', () => {
  test('archive and unarchive from the web route publish project.updated', async () => {
    const events: object[] = [];
    const unsubscribe = H.s.hub.subscribe(H.teamId, {
      nextSeq: () => 1,
      send: async (event) => {
        events.push(event);
      },
    });
    try {
      expect((await req(H.s.app, 'POST', `/api/projects/${H.projectId}/archive`)).status).toBe(200);
      expect((await req(H.s.app, 'POST', `/api/projects/${H.projectId}/unarchive`)).status).toBe(
        200,
      );
    } finally {
      unsubscribe();
    }
    expect(events).toEqual([
      { type: 'project.updated', projectId: H.projectId, teamSeq: expect.any(Number) },
      { type: 'project.updated', projectId: H.projectId, teamSeq: expect.any(Number) },
    ]);
  });

  test('undoing an archive publishes the same event', async () => {
    const events: object[] = [];
    const unsubscribe = H.s.hub.subscribe(H.teamId, {
      nextSeq: () => 1,
      send: async (event) => {
        events.push(event);
      },
    });
    try {
      expect((await req(H.s.app, 'POST', `/api/projects/${H.projectId}/archive`)).status).toBe(200);
      events.length = 0;
      const journal = H.s.db
        .select()
        .from(actionJournal)
        .where(and(eq(actionJournal.targetId, H.projectId), eq(actionJournal.kind, 'run')))
        .orderBy(desc(actionJournal.createdAt))
        .get();
      expect(journal).toBeDefined();
      const undo = await req(H.s.app, 'POST', `/api/actions/journal/${journal?.id}/undo`, {});
      expect(undo.status).toBe(200);
    } finally {
      unsubscribe();
    }
    expect(events).toEqual([
      { type: 'project.updated', projectId: H.projectId, teamSeq: expect.any(Number) },
    ]);
  });

  test('deleting a project publishes the same event', async () => {
    const events: object[] = [];
    const unsubscribe = H.s.hub.subscribe(H.teamId, {
      nextSeq: () => 1,
      send: async (event) => {
        events.push(event);
      },
    });
    try {
      expect((await req(H.s.app, 'DELETE', `/api/projects/${H.projectId}`)).status).toBeLessThan(
        300,
      );
    } finally {
      unsubscribe();
    }
    expect(events).toEqual([
      { type: 'project.updated', projectId: H.projectId, teamSeq: expect.any(Number) },
    ]);
  });
});
