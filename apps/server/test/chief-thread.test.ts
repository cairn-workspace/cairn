import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, routingRule } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { sendChiefMessage } from '../src/services/coordinator/service.js';
import { createProvider } from '../src/services/providers/providers.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

describe('chief thread surface persistence (02 section 4.3 / r5 section 3.6)', () => {
  test('sending a message -> chief_thread + chief_message(user) persisted', async () => {
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: '帮 demo 写一份 CONTRIBUTING.md 贡献指南。',
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { thread: { id: string }; message: { role: string } };
    expect(body.thread.id).toBe(H.threadId);
    expect(body.message.role).toBe('user');
    const threads = H.s.db.select().from(chiefThread).all();
    expect(threads.map((t) => t.id)).toEqual([H.threadId]);
    const msgs = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, body.thread.id))
      .all();
    expect(msgs.some((m) => m.role === 'user')).toBe(true);
  });

  test('no coordinator routing rule -> sending a message 409 (gate clause canon server half, r5 section 2)', async () => {
    H.s.db.delete(routingRule).where(eq(routingRule.use, 'coordinator')).run();
    expect(() =>
      sendChiefMessage(
        { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user },
        H.teamId,
        {
          threadId: H.threadId,
          content: 'x',
        },
      ),
    ).toThrow(HttpError);
  });

  test('no coordinator routing rule but a provider the in-server Coordinator can run -> the message is accepted', () => {
    H.s.db.delete(routingRule).where(eq(routingRule.use, 'coordinator')).run();
    createProvider(
      { db: H.s.db, box: H.s.secretBox },
      {
        teamId: H.teamId,
        body: {
          providerId: 'relay',
          label: 'relay',
          baseUrl: 'http://127.0.0.1:9/v1',
          api: 'openai-completions',
          models: [{ id: 'm1', name: 'm1' }],
        },
        createdBy: H.s.user.id,
      },
    );
    const send = () =>
      sendChiefMessage(
        { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user },
        H.teamId,
        { threadId: H.threadId, content: 'x' },
      );
    expect(send).not.toThrow();
  });
});
